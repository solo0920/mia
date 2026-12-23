// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EegDspPreview } from '../../src/renderer/src/modules/EegDspPreview'
import { useStreamStore } from '../../src/renderer/src/store/stream-store'
import { createMockMia, installMia, mockFns, removeMia, sampleStreamChunk, sampleStreamStatus } from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

beforeEach(() => {
  resetAllStores()
})

afterEach(() => {
  cleanup()
  removeMia()
  resetAllStores()
})

describe('EegDspPreview', () => {
  it('is disabled until stream chunks exist and processes the latest buffer through DSP IPC', async () => {
    const mia = createMockMia()
    const fns = mockFns(mia.api)
    installMia(mia.api)
    render(<EegDspPreview />)
    const button = screen.getByRole('button', { name: 'DSP 預覽目前緩衝' })
    expect(button).toBeDisabled()

    const store = useStreamStore.getState()
    store.beginStart()
    store.applyStatus(
      sampleStreamStatus({
        sessionId: 'sess-1',
        streamId: 'stream-1',
        connectionState: 'connected',
        sessionState: 'RUNNING'
      })
    )
    for (let sequence = 0; sequence < 2; sequence++) {
      store.applyChunkEvent(
        sampleStreamChunk({
          session_id: 'sess-1',
          stream_id: 'stream-1',
          sequence,
          first_sample_index: sequence * 32,
          channels: ['Fz', 'Cz', 'Pz', 'Oz'],
          sample_count: 32,
          samples: Array.from({ length: 4 }, () => Array.from({ length: 32 }, (_, index) => index + 1))
        })
      )
    }
    await waitFor(() => expect(button).toBeEnabled())
    fireEvent.click(button)
    await waitFor(() => expect(mia.api.eegStream.dspChunk).toHaveBeenCalledTimes(2))
    expect(mia.api.eegStream.dspCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        contract: expect.objectContaining({ channel_count: 4, sampling_rate_hz: 256 })
      })
    )
    expect(mia.api.eegStream.dspChunk).toHaveBeenCalledWith(
      expect.objectContaining({
        dspSessionId: 'dsp-0123456789abcdef',
        probs: [0.5, 0.5]
      })
    )
    const results = await screen.findByLabelText('DSP 預覽結果')
    expect(results).toHaveTextContent('4 channels × 32 samples')
    expect(results).toHaveTextContent('缺口重置')
    expect(results).toHaveTextContent('否')
    fireEvent.click(screen.getByRole('button', { name: '寫入 Parquet（研究）' }))
    await waitFor(() => expect(mia.api.deployment.recordParquet).toHaveBeenCalledWith(
      expect.objectContaining({
        channelCount: 4,
        samplingRateHz: 256,
        raw: expect.any(Array),
        filtered: expect.any(Array)
      })
    ))
    expect(await screen.findByLabelText('Parquet 錄製結果')).toHaveTextContent('PARQ-MOCK0001')
  })

  it('shows a bridge error instead of crashing when main IPC fails', async () => {
    const mia = createMockMia()
    const fns = mockFns(mia.api)
    fns.eegStreamDspCreate = async () => ({
      ok: false as const,
      error: { code: 'DSP_DOWN', message: 'DSP 服務不可用' }
    })
    installMia(mia.api)
    const store = useStreamStore.getState()
    store.beginStart()
    store.applyStatus(
      sampleStreamStatus({
        sessionId: 'sess-1',
        streamId: 'stream-1',
        connectionState: 'connected',
        sessionState: 'RUNNING'
      })
    )
    store.applyChunkEvent(
      sampleStreamChunk({
        session_id: 'sess-1',
        stream_id: 'stream-1',
        sequence: 0,
        first_sample_index: 0
      })
    )
    render(<EegDspPreview />)
    fireEvent.click(screen.getByRole('button', { name: 'DSP 預覽目前緩衝' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('DSP 服務不可用')
  })
})
