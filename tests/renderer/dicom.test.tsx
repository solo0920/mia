// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DicomRenderRequest, DicomRenderResult, Result } from '../../src/shared/types'
import { DicomViewer } from '../../src/renderer/src/components/DicomViewer'
import { useDicomStore } from '../../src/renderer/src/store/dicom-store'
import { renderHydratedApp } from './helpers/app'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  removeMia,
  sampleDicomMeta,
  sampleDicomRender,
  setWindowWidth,
  uninstallCanvasMock,
  type MockMiaController,
  type MockCanvasContext
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

let mia: MockMiaController
let fns: Record<string, unknown>
let canvasMock: MockCanvasContext

function renderEcho(request: DicomRenderRequest, base?: Partial<DicomRenderResult>): Result<DicomRenderResult> {
  const meta = useDicomStore.getState().instances.find((i) => i.instanceId === request.instanceId)
  return {
    ok: true,
    data: sampleDicomRender({
      instanceId: request.instanceId,
      frame: request.frame ?? 0,
      frames: Math.max(1, meta?.numberOfFrames ?? 1),
      isColor: meta?.isColor ?? false,
      windowCenter: request.windowCenter ?? meta?.windowPresets[0]?.center ?? 40,
      windowWidth: request.windowWidth ?? meta?.windowPresets[0]?.width ?? 400,
      defaultCenter: meta?.windowPresets[0]?.center ?? 40,
      defaultWidth: meta?.windowPresets[0]?.width ?? 400,
      ...base
    })
  }
}

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  canvasMock = installCanvasMock()
  mia = createMockMia()
  fns = (mia.api as unknown as { __renderFns: Record<string, unknown> }).__renderFns
  fns.render = async (request: DicomRenderRequest) => renderEcho(request)
  installMia(mia.api)
})

afterEach(() => {
  cleanup()
  removeMia()
  uninstallCanvasMock()
})

async function importMetas(metas: ReturnType<typeof sampleDicomMeta>[], errors: Array<{ path: string; message: string }> = []) {
  fns.pickFiles = async () => ({
    ok: true as const,
    data: { imported: metas, errors, scanned: metas.length + errors.length }
  })
  await renderHydratedApp()
  navigateDicom()
  await waitFor(() =>
    expect(document.querySelector('[data-module="dicom"]')).not.toHaveAttribute('hidden')
  )
  // Click the aside import button (main empty-state also has one).
  const aside = document.querySelector('aside.module-aside') as HTMLElement
  const asideButtons = within(aside).getAllByRole('button', { name: '匯入 DICOM 檔案' })
  fireEvent.click(asideButtons[0] as HTMLElement)
  await waitFor(() => expect(useDicomStore.getState().instances.length).toBe(metas.length))
}

function navigateDicom(): void {
  act(() => {
    const button = document.querySelector('button[aria-label="DICOM"]') as HTMLElement
    fireEvent.click(button)
  })
}

describe('DICOM module UI & import', () => {
  it('shows empty guidance in aside and main before any import', async () => {
    await renderHydratedApp()
    navigateDicom()
    const aside = document.querySelector('aside.module-aside') as HTMLElement
    await waitFor(() => expect(within(aside).getByText('尚未匯入 DICOM 資料。')).toBeInTheDocument())
    expect(within(aside).getByRole('button', { name: '匯入 DICOM 檔案' })).toBeInTheDocument()
    expect(within(aside).getByRole('button', { name: '匯入資料夾' })).toBeInTheDocument()

    const dicomModule = document.querySelector('[data-module="dicom"]') as HTMLElement
    expect(within(dicomModule).getByRole('heading', { name: '尚未匯入 DICOM 資料' })).toBeInTheDocument()
    expect(within(dicomModule).getByRole('button', { name: '匯入 DICOM 檔案' })).toBeInTheDocument()
    expect(within(dicomModule).getByRole('button', { name: '匯入資料夾' })).toBeInTheDocument()
  })

  it('imports files, renders Study/Series tree and reports mixed import errors', async () => {
    const older = sampleDicomMeta({
      instanceId: 'b1',
      studyInstanceUid: '2.1',
      seriesInstanceUid: '2.1.1',
      patientName: 'ROE^JANE',
      studyDate: '20260110',
      studyDescription: 'Old CT',
      seriesDescription: 'Old Series',
      instanceNumber: 1
    })
    const s1 = sampleDicomMeta({
      instanceId: 's1-i1',
      studyInstanceUid: '1.1',
      seriesInstanceUid: '1.1.1',
      seriesDescription: 'CT Axial',
      seriesNumber: '1',
      instanceNumber: 1
    })
    const s2 = sampleDicomMeta({
      instanceId: 's1-i2',
      studyInstanceUid: '1.1',
      seriesInstanceUid: '1.1.2',
      seriesDescription: 'MR T2',
      seriesNumber: '2',
      modality: 'MR',
      instanceNumber: 1
    })
    await importMetas([s2, older, s1], [{ path: '/data/dicom/corrupt.dcm', message: '不是有效的 DICOM 檔案' }])
    navigateDicom()

    const aside = document.querySelector('aside.module-aside') as HTMLElement
    const summary = await within(aside).findByRole('status')
    expect(summary).toHaveTextContent('成功匯入 3 筆，1 筆失敗')
    expect(summary).toHaveTextContent('corrupt.dcm')
    expect(summary).toHaveTextContent('不是有效的 DICOM 檔案')

    // Study tree shows patient/date/description/series count.
    expect(within(aside).getByText('DOE^JOHN')).toBeInTheDocument()
    expect(within(aside).getByText('ROE^JANE')).toBeInTheDocument()
    expect(within(aside).getByText(/20260115 · Chest CT/)).toBeInTheDocument()
    expect(within(aside).getAllByText('2 個序列')).toHaveLength(1)
    expect(within(aside).getAllByText('1 個序列')).toHaveLength(1)

    // Series nodes show modality, description and count.
    expect(within(aside).getByText(/CT Axial/)).toBeInTheDocument()
    expect(within(aside).getByText(/MR T2/)).toBeInTheDocument()
    expect(within(aside).getAllByText('1 張影像').length).toBeGreaterThanOrEqual(2)

    // Selecting the second series loads its first instance and marks it selected.
    const seriesButton = within(aside).getByText(/MR T2/).closest('button') as HTMLElement
    fireEvent.click(seriesButton)
    await waitFor(() => expect(useDicomStore.getState().selectedInstanceId).toBe('s1-i2'))
    expect(seriesButton).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() =>
      expect(mia.api.dicom.render).toHaveBeenLastCalledWith(
        expect.objectContaining({ instanceId: 's1-i2' })
      )
    )

    // Instance rows are sorted by Instance Number within the selected series.
    useDicomStore.getState().selectSeries('1.1', '1.1.2')
    const instanceRows = within(aside).getAllByRole('button', { name: /Instance 1/ })
    expect(instanceRows.some((row) => row.getAttribute('aria-current') === 'true')).toBe(true)
  })

  it('supports drag-and-drop import on the main DICOM area', async () => {
    const dropped = sampleDicomMeta({ instanceId: 'drop-1', sourcePath: '/drop/drop.dcm' })
    fns.importPaths = vi.fn(async (paths: string[]) => ({
      ok: true as const,
      data: { imported: [dropped], errors: [], scanned: paths.length }
    }))
    await renderHydratedApp()
    navigateDicom()
    const dicomModule = document.querySelector('.dicom-module') as HTMLElement
    const file = new File(['x'], 'drop.dcm')
    fireEvent.drop(dicomModule, { dataTransfer: { files: [file] } })
    await waitFor(() => expect(fns.importPaths).toHaveBeenCalledWith(['/drop/drop.dcm']))
    await waitFor(() => expect(useDicomStore.getState().instances.map((i) => i.instanceId)).toEqual(['drop-1']))
  })
})

describe('DicomViewer rendering, HUD and metadata', () => {
  it('renders the selected instance, updates HUD, draws canvas and shows metadata tags in side pane', async () => {
    const meta1 = sampleDicomMeta({ instanceId: 'v1', instanceNumber: 1, seriesInstanceUid: 's.1' })
    const meta2 = sampleDicomMeta({ instanceId: 'v2', instanceNumber: 2, seriesInstanceUid: 's.1', sopInstanceUid: '1.2.3.4.2' })
    await importMetas([meta1, meta2])
    navigateDicom()

    const dicomModule = document.querySelector('[data-module="dicom"]') as HTMLElement
    await waitFor(() => expect(within(dicomModule).getByText(/病人：DOE\^JOHN/)).toBeInTheDocument())
    expect(within(dicomModule).getByText(/模態：CT/)).toBeInTheDocument()
    expect(within(dicomModule).getByText(/檢查：Chest CT/)).toBeInTheDocument()
    expect(within(dicomModule).getByText(/序列：Axial/)).toBeInTheDocument()
    expect(within(dicomModule).getByText(/影像：1\/2/)).toBeInTheDocument()
    expect(within(dicomModule).getAllByText(/W:400 \/ L:40/).length).toBeGreaterThanOrEqual(1)
    expect(mia.api.dicom.render).toHaveBeenCalledWith({ instanceId: 'v1', frame: 0 })
    expect(canvasMock.calls.some((c) => c.method === 'putImageData')).toBe(true)

    // Canvas has the intrinsic rendered dimensions.
    const canvas = dicomModule.querySelector('canvas') as HTMLCanvasElement
    expect(canvas.width).toBe(2)
    expect(canvas.height).toBe(2)

    // Metadata side pane shows the tag table with group-element, VR, name and value.
    const sidePane = document.querySelector('aside.side-pane') as HTMLElement
    expect(within(sidePane).getByText('DOE^JOHN', { selector: 'dd' })).toBeInTheDocument()
    expect(within(sidePane).getByText('0010,0010')).toBeInTheDocument()
    expect(within(sidePane).getByText('PN')).toBeInTheDocument()
    expect(within(sidePane).getByText('PatientName')).toBeInTheDocument()
    expect(within(sidePane).getByText('DOE^JOHN', { selector: 'td' })).toBeInTheDocument()

    // Nested sequence tags are expandable/collapsible.
    expect(within(sidePane).getByText('0040,1001')).toBeInTheDocument()
    const collapse = within(sidePane).getByRole('button', { name: /收合 RequestAttributesSequence/ })
    expect(collapse).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(collapse)
    expect(within(sidePane).queryByText('0040,1001')).not.toBeInTheDocument()
    fireEvent.click(within(sidePane).getByRole('button', { name: /展開 RequestAttributesSequence/ }))
    expect(within(sidePane).getByText('0040,1001')).toBeInTheDocument()

    // Switch instance from the tree.
    const aside = document.querySelector('aside.module-aside') as HTMLElement
    const instance2 = within(aside).getByText(/Instance 2/).closest('button') as HTMLElement
    fireEvent.click(instance2)
    await waitFor(() => expect(within(dicomModule).getByText(/影像：2\/2/)).toBeInTheDocument())
    expect(instance2).toHaveAttribute('aria-current', 'true')
    expect(mia.api.dicom.render).toHaveBeenLastCalledWith(expect.objectContaining({ instanceId: 'v2' }))
  })

  it('shows 未知 for missing patient fields in HUD and metadata panel', async () => {
    const meta = sampleDicomMeta({
      instanceId: 'missing',
      patientName: '',
      patientId: '',
      studyDescription: '',
      seriesDescription: ''
    })
    await importMetas([meta])
    navigateDicom()
    const dicomModule = document.querySelector('[data-module="dicom"]') as HTMLElement
    await waitFor(() => expect(within(dicomModule).getByText(/病人：未知/)).toBeInTheDocument())
    expect(within(dicomModule).getByText(/檢查：未知/)).toBeInTheDocument()
    expect(within(dicomModule).getByText(/序列：未知/)).toBeInTheDocument()
    const sidePane = document.querySelector('aside.side-pane') as HTMLElement
    const summary = within(sidePane).getByRole('region', { name: '影像摘要' })
    expect(within(summary).getByText('病人姓名').nextElementSibling).toHaveTextContent('未知')
    expect(within(summary).getByText('病人 ID').nextElementSibling).toHaveTextContent('未知')
  })

  it('explains missing pixel data while keeping metadata viewable', async () => {
    const noPixels = sampleDicomMeta({
      instanceId: 'sr-1',
      hasPixelData: false,
      sopClassUid: '1.2.840.10008.5.1.4.1.1.88.11',
      seriesDescription: 'Structured Report'
    })
    await importMetas([noPixels])
    navigateDicom()
    const dicomModule = document.querySelector('[data-module="dicom"]') as HTMLElement
    const alert = await within(dicomModule).findByRole('alert')
    expect(alert).toHaveTextContent(/沒有像素資料/)
    expect(mia.api.dicom.render).not.toHaveBeenCalled()
    const sidePane = document.querySelector('aside.side-pane') as HTMLElement
    expect(within(sidePane).getByText('Structured Report', { selector: 'dd' })).toBeInTheDocument()
    expect(within(sidePane).getByText('0010,0010')).toBeInTheDocument()
  })

  it('shows a clear error for unsupported transfer syntax and recovers when switching instances', async () => {
    const bad = sampleDicomMeta({
      instanceId: 'bad-ts',
      instanceNumber: 1,
      transferSyntaxUid: '1.2.840.10008.1.2.4.999'
    })
    const good = sampleDicomMeta({ instanceId: 'good-ts', instanceNumber: 2, sopInstanceUid: '1.2.3.4.9' })
    fns.render = async (request: DicomRenderRequest) => {
      if (request.instanceId === 'bad-ts') {
        return { ok: false as const, error: { code: 'UNSUPPORTED_TRANSFER_SYNTAX', message: '不支援的傳輸語法：1.2.840.10008.1.2.4.999' } }
      }
      return renderEcho(request)
    }
    await importMetas([bad, good])
    navigateDicom()
    const dicomModule = document.querySelector('[data-module="dicom"]') as HTMLElement
    const alert = await within(dicomModule).findByRole('alert')
    expect(alert).toHaveTextContent(/不支援的傳輸語法/)
    const sidePane = document.querySelector('aside.side-pane') as HTMLElement
    expect(within(sidePane).getByText('0010,0010')).toBeInTheDocument()

    const aside = document.querySelector('aside.module-aside') as HTMLElement
    fireEvent.click(within(aside).getByText(/Instance 2/).closest('button') as HTMLElement)
    await waitFor(() => expect(within(dicomModule).queryByText(/不支援的傳輸語法/)).not.toBeInTheDocument())
    expect(within(dicomModule).getByText(/W:400 \/ L:40/)).toBeInTheDocument()
  })

  it('hides window/level controls for color images and shows the color notice', async () => {
    const rgb = sampleDicomMeta({
      instanceId: 'rgb-1',
      isColor: true,
      modality: 'OT',
      windowPresets: [],
      seriesDescription: 'RGB Photo'
    })
    fns.render = async (request: DicomRenderRequest) =>
      renderEcho(request, { isColor: true, windowCenter: null, windowWidth: null, defaultCenter: null, defaultWidth: null })
    await importMetas([rgb])
    navigateDicom()
    const dicomModule = document.querySelector('[data-module="dicom"]') as HTMLElement
    await waitFor(() => expect(within(dicomModule).getByText(/彩色影像：不適用窗寬窗位調整/)).toBeInTheDocument())
    expect(within(dicomModule).queryByRole('group', { name: '窗寬窗位控制' })).not.toBeInTheDocument()
    expect(within(dicomModule).queryByLabelText('窗寬')).not.toBeInTheDocument()
    expect(within(dicomModule).queryByText(/W:/)).not.toBeInTheDocument()
    // HUD marks it as a color image.
    const hud = dicomModule.querySelector('.dicom-hud') as HTMLElement
    expect(within(hud).getByText('彩色影像')).toBeInTheDocument()
  })
})

describe('Window/level & multi-frame controls', () => {
  it('switches presets, updates via numeric and slider controls, supports reset and drag adjust', async () => {
    const meta = sampleDicomMeta({
      instanceId: 'wl-1',
      windowPresets: [
        { center: 40, width: 400, label: 'Soft tissue' },
        { center: -600, width: 1500, label: 'Lung' }
      ]
    })
    await importMetas([meta])
    navigateDicom()
    const dicomModule = document.querySelector('[data-module="dicom"]') as HTMLElement
    await waitFor(() => expect(within(dicomModule).getByText(/W:400 \/ L:40/)).toBeInTheDocument())

    const soft = within(dicomModule).getByRole('button', { name: 'Soft tissue' })
    const lung = within(dicomModule).getByRole('button', { name: 'Lung' })
    expect(soft).toHaveAttribute('aria-pressed', 'true')
    expect(lung).toHaveAttribute('aria-pressed', 'false')

    // Preset switching.
    fireEvent.click(lung)
    await waitFor(() => expect(within(dicomModule).getByText(/W:1500 \/ L:-600/)).toBeInTheDocument())
    expect(mia.api.dicom.render).toHaveBeenLastCalledWith({ instanceId: 'wl-1', frame: 0, windowCenter: -600, windowWidth: 1500 })
    expect(lung).toHaveAttribute('aria-pressed', 'true')
    expect(soft).toHaveAttribute('aria-pressed', 'false')

    // Numeric inputs update width then center.
    const widthInput = within(dicomModule).getByLabelText('窗寬')
    fireEvent.change(widthInput, { target: { value: '350' } })
    await waitFor(() => expect(within(dicomModule).getByText(/W:350 \/ L:-600/)).toBeInTheDocument())
    const centerInput = within(dicomModule).getByLabelText('窗位')
    fireEvent.change(centerInput, { target: { value: '50' } })
    await waitFor(() => expect(within(dicomModule).getByText(/W:350 \/ L:50/)).toBeInTheDocument())
    expect(mia.api.dicom.render).toHaveBeenLastCalledWith({ instanceId: 'wl-1', frame: 0, windowCenter: 50, windowWidth: 350 })

    // Sliders.
    fireEvent.change(within(dicomModule).getByLabelText('窗寬滑桿'), { target: { value: '500' } })
    await waitFor(() => expect(within(dicomModule).getByText(/W:500 \/ L:50/)).toBeInTheDocument())
    fireEvent.change(within(dicomModule).getByLabelText('窗位滑桿'), { target: { value: '-100' } })
    await waitFor(() => expect(within(dicomModule).getByText(/W:500 \/ L:-100/)).toBeInTheDocument())

    // Reset returns to DICOM defaults.
    fireEvent.click(within(dicomModule).getByRole('button', { name: '重設窗值' }))
    await waitFor(() => expect(within(dicomModule).getByText(/W:400 \/ L:40/)).toBeInTheDocument())
    expect(mia.api.dicom.render).toHaveBeenLastCalledWith({ instanceId: 'wl-1', frame: 0 })
    expect(soft).toHaveAttribute('aria-pressed', 'true')

    // Dragging the image adjusts window width/center.
    const stage = dicomModule.querySelector('.viewer-stage') as HTMLElement
    fireEvent.pointerDown(stage, { pointerId: 1, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(stage, { pointerId: 1, clientX: 110, clientY: 105 })
    fireEvent.pointerUp(stage, { pointerId: 1, clientX: 110, clientY: 105 })
    await waitFor(() => expect(within(dicomModule).getByText(/W:420 \/ L:50/)).toBeInTheDocument())
  })

  it('navigates multi-frame images with buttons, slider and keyboard, clamping at boundaries', async () => {
    const meta = sampleDicomMeta({ instanceId: 'mf-1', numberOfFrames: 3 })
    fns.render = async (request: DicomRenderRequest) =>
      renderEcho(request, { frames: 3, frame: request.frame ?? 0 })
    await importMetas([meta])
    navigateDicom()
    const dicomModule = document.querySelector('[data-module="dicom"]') as HTMLElement
    await waitFor(() => expect(within(dicomModule).getByText('幀 1/3')).toBeInTheDocument())

    const prev = within(dicomModule).getByRole('button', { name: '上一幀' })
    const next = within(dicomModule).getByRole('button', { name: '下一幀' })
    expect(prev).toBeDisabled()
    expect(next).toBeEnabled()

    fireEvent.click(next)
    await waitFor(() => expect(within(dicomModule).getByText('幀 2/3')).toBeInTheDocument())
    expect(mia.api.dicom.render).toHaveBeenLastCalledWith(expect.objectContaining({ frame: 1 }))
    expect(prev).toBeEnabled()

    const viewer = within(dicomModule).getByRole('region', { name: 'DICOM 影像檢視器' })
    viewer.focus()
    fireEvent.keyDown(viewer, { key: 'ArrowRight' })
    await waitFor(() => expect(within(dicomModule).getByText('幀 3/3')).toBeInTheDocument())
    expect(next).toBeDisabled()
    // ArrowRight at the last frame clamps.
    fireEvent.keyDown(viewer, { key: 'ArrowRight' })
    expect(within(dicomModule).getByText('幀 3/3')).toBeInTheDocument()

    fireEvent.keyDown(viewer, { key: 'ArrowLeft' })
    await waitFor(() => expect(within(dicomModule).getByText('幀 2/3')).toBeInTheDocument())
    fireEvent.change(within(dicomModule).getByLabelText('幀索引'), { target: { value: '0' } })
    await waitFor(() => expect(within(dicomModule).getByText('幀 1/3')).toBeInTheDocument())
    // ArrowLeft at the first frame stays clamped.
    fireEvent.keyDown(viewer, { key: 'ArrowLeft' })
    expect(within(dicomModule).getByText('幀 1/3')).toBeInTheDocument()
  })

  it('hides frame navigation for single-frame images', async () => {
    const single = sampleDicomMeta({ instanceId: 'sf-1', numberOfFrames: 1 })
    await importMetas([single])
    navigateDicom()
    const dicomModule = document.querySelector('[data-module="dicom"]') as HTMLElement
    await waitFor(() => expect(within(dicomModule).getByText(/W:400 \/ L:40/)).toBeInTheDocument())
    expect(within(dicomModule).queryByRole('button', { name: '下一幀' })).not.toBeInTheDocument()
    expect(within(dicomModule).queryByLabelText('幀索引')).not.toBeInTheDocument()
  })

  it('discards stale render responses that resolve after newer requests', async () => {
    const meta = sampleDicomMeta({ instanceId: 'stale-1' })
    const pending: Array<{
      request: DicomRenderRequest
      resolve: (value: Result<DicomRenderResult>) => void
    }> = []
    fns.render = (request: DicomRenderRequest) =>
      new Promise((resolve) => {
        pending.push({ request, resolve })
      })

    render(<DicomViewer meta={meta} />)
    await waitFor(() => expect(pending).toHaveLength(1))
    expect(pending[0]?.request).toEqual({ instanceId: 'stale-1', frame: 0 })

    // Resolve the initial render so the window/level controls appear.
    await act(async () => {
      pending[0]?.resolve({
        ok: true,
        data: sampleDicomRender({ instanceId: 'stale-1', windowCenter: 40, windowWidth: 400 })
      })
    })
    await waitFor(() => expect(screen.getByText(/W:400 \/ L:40/)).toBeInTheDocument())

    // Trigger two more requests: width then center.
    fireEvent.change(screen.getByLabelText('窗寬'), { target: { value: '420' } })
    await waitFor(() => expect(pending).toHaveLength(2))
    fireEvent.change(screen.getByLabelText('窗位'), { target: { value: '45' } })
    await waitFor(() => expect(pending).toHaveLength(3))
    expect(pending[2]?.request).toEqual({
      instanceId: 'stale-1',
      frame: 0,
      windowCenter: 45,
      windowWidth: 420
    })

    // Newest request resolves first.
    await act(async () => {
      pending[2]?.resolve({
        ok: true,
        data: sampleDicomRender({
          instanceId: 'stale-1',
          windowCenter: 45,
          windowWidth: 420
        })
      })
    })
    await waitFor(() => expect(screen.getByText(/W:420 \/ L:45/)).toBeInTheDocument())

    // Older request resolving later must be ignored.
    await act(async () => {
      pending[1]?.resolve({
        ok: true,
        data: sampleDicomRender({ instanceId: 'stale-1', windowCenter: 999, windowWidth: 1999 })
      })
    })
    expect(screen.getByText(/W:420 \/ L:45/)).toBeInTheDocument()
    expect(screen.queryByText(/W:1999 \/ L:999/)).not.toBeInTheDocument()
  })
})

describe('DICOM Waveform native viewer routing', () => {
  it('renders a native multi-channel waveform viewer and keeps sidebar descriptors without invoking the image renderer', async () => {
    const waveform = sampleDicomMeta({
      instanceId: 'wf-1',
      modality: 'EEG',
      sopClassUid: '1.2.840.10008.5.1.4.1.1.9.7.1',
      seriesDescription: 'Routine Scalp EEG',
      hasPixelData: false,
      hasWaveformData: true,
      waveform: {
        multiplexGroups: 1,
        channels: [
          {
            index: 0,
            label: 'Fc5',
            codedSource: { codeValue: '7:1105', codingScheme: 'MDC', codeMeaning: 'FC5' },
            unit: 'uV',
            sensitivity: 1,
            correctionFactor: 1,
            baseline: 0,
            bitsStored: 16
          },
          {
            index: 1,
            label: 'Cz',
            codedSource: { codeValue: '7:1016', codingScheme: 'MDC', codeMeaning: 'Cz' },
            unit: 'uV',
            sensitivity: 0.00305180437934,
            correctionFactor: 1,
            baseline: 0.00152590218967,
            bitsStored: 16
          }
        ],
        samplingFrequency: 160,
        sampleCount: 20000,
        durationSec: 125,
        bitsAllocated: 16,
        bitsStored: 16,
        sampleInterpretation: 'SS',
        annotations: [{ onsetSec: 0, durationSec: 4.2, text: 'T0', channelIndexes: [0] }]
      }
    })
    await importMetas([waveform])
    navigateDicom()
    const dicomModule = document.querySelector('[data-module="dicom"]') as HTMLElement
    const viewer = await within(dicomModule).findByRole('region', { name: 'DICOM 波形檢視器' })
    expect(within(viewer).getByText('Routine Scalp EEG')).toBeInTheDocument()
    expect(within(viewer).getAllByText(/160 Hz/).length).toBeGreaterThan(0)
    expect(within(viewer).getByText(/時間長度 125\.00 秒/)).toBeInTheDocument()
    expect(within(viewer).getByRole('img', { name: 'DICOM Waveform 波形畫布' })).toBeInTheDocument()
    expect(within(viewer).getByRole('checkbox', { name: '顯示通道 Fc5' })).toBeChecked()
    expect(within(viewer).getByRole('checkbox', { name: '顯示通道 Cz' })).toBeChecked()
    await waitFor(() =>
      expect(mia.api.dicom.waveformEnvelope).toHaveBeenCalledWith({
        instanceId: 'wf-1',
        channels: [0, 1],
        t0: 0,
        t1: 10,
        widthPx: 704
      })
    )
    expect(mia.api.dicom.render).not.toHaveBeenCalled()

    const aside = document.querySelector('aside.module-aside') as HTMLElement
    expect(within(aside).getByText('（Waveform）')).toBeInTheDocument()
    const sidePane = document.querySelector('aside.side-pane') as HTMLElement
    expect(within(sidePane).getByRole('region', { name: 'Waveform 摘要' })).toBeInTheDocument()
    expect(within(sidePane).getByText('Waveform 中繼資料')).toBeInTheDocument()
    expect(within(sidePane).getByText('160 Hz')).toBeInTheDocument()
    expect(within(sidePane).getByText('Fc5')).toBeInTheDocument()
    expect(within(sidePane).getByText('Cz')).toBeInTheDocument()
    expect(within(sidePane).getByText(/MDC:7:1105 FC5/)).toBeInTheDocument()
    expect(within(sidePane).getByText(/onset 0\.000s · duration 4\.200s · T0/)).toBeInTheDocument()
  })
})
