// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  DicomRenderRequest,
  PacsInstance,
  PacsProfile,
  PacsProfilesState,
  PacsRetrieveResult,
  PacsSeries,
  PacsStudy
} from '../../src/shared/types'
import { usePacsStore } from '../../src/renderer/src/store/pacs-store'
import { clickNav, renderHydratedApp } from './helpers/app'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  removeMia,
  sampleDicomMeta,
  sampleDicomRender,
  setWindowWidth,
  uninstallCanvasMock,
  type MockMiaController
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

let mia: MockMiaController
let fns: Record<string, unknown>
let canvasMock: ReturnType<typeof installCanvasMock>

function webProfile(overrides: Partial<PacsProfile> = {}): PacsProfile {
  return {
    id: 'p1',
    name: 'Cloud PACS',
    protocol: 'dicomweb',
    baseUrl: 'https://pacs.example.com/dicomweb',
    authType: 'none',
    verifyTls: true,
    hasSecret: false,
    ...overrides
  }
}

function dimseProfile(overrides: Partial<PacsProfile> = {}): PacsProfile {
  return {
    id: 'd1',
    name: 'Orthanc DIMSE',
    protocol: 'dimse',
    host: '127.0.0.1',
    port: 11112,
    calledAeTitle: 'ORTHANC',
    callingAeTitle: 'MIA_SCU',
    hasSecret: false,
    ...overrides
  }
}

function sampleStudy(overrides: Partial<PacsStudy> = {}): PacsStudy {
  return {
    studyInstanceUid: '1.2.840.10008.1',
    patientName: 'DOE^JOHN',
    patientId: 'P001',
    studyDate: '20260115',
    studyDescription: 'Chest CT',
    modalities: 'CT',
    accessionNumber: 'ACC1',
    numberOfSeries: 1,
    numberOfInstances: 2,
    ...overrides
  }
}

function sampleSeries(overrides: Partial<PacsSeries> = {}): PacsSeries {
  return {
    studyInstanceUid: '1.2.840.10008.1',
    seriesInstanceUid: '1.2.840.10008.1.1',
    modality: 'CT',
    seriesDescription: 'CT Axial',
    seriesNumber: '1',
    numberOfInstances: 2,
    ...overrides
  }
}

function sampleInstance(overrides: Partial<PacsInstance> = {}): PacsInstance {
  return {
    studyInstanceUid: '1.2.840.10008.1',
    seriesInstanceUid: '1.2.840.10008.1.1',
    sopInstanceUid: '1.2.840.10008.1.1.1',
    sopClassUid: '1.2.840.10008.5.1.4.1.1.2',
    instanceNumber: 1,
    rows: 64,
    columns: 64,
    transferSyntaxUid: '1.2.840.10008.1.2.1',
    ...overrides
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function installMock(profiles: PacsProfile[], activeProfileId: string | null = profiles[0]?.id ?? null) {
  const profilesState: PacsProfilesState = { profiles, activeProfileId }
  mia = createMockMia({ profilesState })
  fns = (mia.api as unknown as { __renderFns: Record<string, unknown> }).__renderFns
  installMia(mia.api)
  return profilesState
}

async function openPacs() {
  await renderHydratedApp()
  clickNav('PACS')
  await waitFor(() => expect(usePacsStore.getState().profilesLoaded).toBe(true))
  return {
    aside: document.querySelector('aside.module-aside') as HTMLElement,
    main: document.querySelector('[data-module="pacs"]') as HTMLElement,
    sidePane: document.querySelector('aside.side-pane') as HTMLElement
  }
}

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  canvasMock = installCanvasMock()
  fns = {}
  fns.render = async (request: DicomRenderRequest) => ({
    ok: true,
    data: sampleDicomRender({
      instanceId: request.instanceId,
      windowCenter: request.windowCenter ?? 40,
      windowWidth: request.windowWidth ?? 400
    })
  })
})

afterEach(() => {
  cleanup()
  removeMia()
  uninstallCanvasMock()
})

describe('PACS configuration UI', () => {
  it('shows guidance in aside and main when no profiles exist and opens the form', async () => {
    installMock([])
    const { aside, main } = await openPacs()
    await waitFor(() => expect(within(main).getByRole('heading', { name: '尚未設定 PACS 伺服器' })).toBeInTheDocument())
    expect(within(aside).getByText('尚未新增 PACS 伺服器設定。')).toBeInTheDocument()
    expect(within(main).getByRole('button', { name: '新增伺服器' })).toBeInTheDocument()

    fireEvent.click(within(main).getByRole('button', { name: '新增伺服器' }))
    expect(within(aside).getByRole('heading', { name: '新增伺服器' })).toBeInTheDocument()
    expect(within(aside).getByLabelText('名稱')).toBeInTheDocument()
    expect(within(aside).getByLabelText('Base URL')).toBeInTheDocument()
  })

  it('prefills the local Orthanc demo profile without storing a password', async () => {
    installMock([])
    const { aside } = await openPacs()
    const button = await within(aside).findByRole('button', { name: '建立本機 Orthanc 設定' })
    expect(within(aside).getByText('http://127.0.0.1:8042/dicom-web/')).toBeInTheDocument()
    fireEvent.click(button)
    expect(within(aside).getByLabelText('名稱')).toHaveValue('本機 Orthanc Demo')
    expect(within(aside).getByLabelText('協定類型')).toHaveValue('dicomweb')
    expect(within(aside).getByLabelText('Base URL')).toHaveValue('http://127.0.0.1:8042/dicom-web/')
    expect(within(aside).getByLabelText('驗證方式')).toHaveValue('basic')
    expect(within(aside).getByLabelText('使用者名稱')).toHaveValue('orthanc')
    expect(within(aside).getByLabelText('密碼')).toHaveValue('')
  })

  it('validates profile fields, saves DICOMweb/DIMSE profiles and edits existing ones', async () => {
    installMock([])
    const { aside } = await openPacs()
    await waitFor(() => expect(within(aside).getByRole('button', { name: '新增伺服器' })).toBeInTheDocument())

    // Invalid DICOMweb URL without protocol is rejected locally with a field error.
    fireEvent.click(within(aside).getByRole('button', { name: '新增伺服器' }))
    fireEvent.change(within(aside).getByLabelText('名稱'), { target: { value: 'Cloud PACS' } })
    fireEvent.change(within(aside).getByLabelText('Base URL'), { target: { value: 'pacs.example.com/dicomweb' } })
    fireEvent.click(within(aside).getByRole('button', { name: '儲存設定檔' }))
    await waitFor(() =>
      expect(within(aside).getByText(/Base URL 格式無效/)).toBeInTheDocument()
    )
    expect(mia.api.pacs.saveProfile).not.toHaveBeenCalled()

    // Fix URL and use Bearer auth (secret is sent once on save).
    fireEvent.change(within(aside).getByLabelText('Base URL'), { target: { value: 'https://pacs.example.com/dicomweb/' } })
    fireEvent.change(within(aside).getByLabelText('驗證方式'), { target: { value: 'bearer' } })
    fireEvent.click(within(aside).getByRole('button', { name: '儲存設定檔' }))
    await waitFor(() => expect(within(aside).getByText(/Bearer 驗證需要 Token/)).toBeInTheDocument())
    fireEvent.change(within(aside).getByLabelText('Bearer Token'), { target: { value: 's3cr3t-token' } })
    fireEvent.click(within(aside).getByRole('button', { name: '儲存設定檔' }))
    await waitFor(() => expect(mia.api.pacs.saveProfile).toHaveBeenCalledTimes(1))
    expect(mia.api.pacs.saveProfile).toHaveBeenLastCalledWith({
      name: 'Cloud PACS',
      protocol: 'dicomweb',
      baseUrl: 'https://pacs.example.com/dicomweb',
      authType: 'bearer',
      verifyTls: true,
      secret: 's3cr3t-token'
    })
    await waitFor(() => expect(usePacsStore.getState().profiles).toHaveLength(1))
    expect(within(aside).getByLabelText('選擇 PACS 伺服器')).toHaveValue('p1')
    expect(within(aside).getByText('https://pacs.example.com/dicomweb')).toBeInTheDocument()
    expect(within(aside).getByText(/已儲存秘密（已遮蔽/)).toBeInTheDocument()

    // DIMSE with out-of-range port is rejected with a field error.
    fireEvent.click(within(aside).getByRole('button', { name: '新增伺服器' }))
    fireEvent.change(within(aside).getByLabelText('名稱'), { target: { value: 'Orthanc DIMSE' } })
    fireEvent.change(within(aside).getByLabelText('協定類型'), { target: { value: 'dimse' } })
    fireEvent.change(within(aside).getByLabelText('Host'), { target: { value: '127.0.0.1' } })
    fireEvent.change(within(aside).getByLabelText('Port'), { target: { value: '70000' } })
    fireEvent.change(within(aside).getByLabelText('Called AE Title'), { target: { value: 'ORTHANC' } })
    fireEvent.change(within(aside).getByLabelText('Calling AE Title'), { target: { value: 'MIA_SCU' } })
    fireEvent.click(within(aside).getByRole('button', { name: '儲存設定檔' }))
    await waitFor(() =>
      expect(within(aside).getByText(/Port 必須是 1–65535 的整數/)).toBeInTheDocument()
    )
    expect(mia.api.pacs.saveProfile).toHaveBeenCalledTimes(1)

    fireEvent.change(within(aside).getByLabelText('Port'), { target: { value: '11112' } })
    fireEvent.click(within(aside).getByRole('button', { name: '儲存設定檔' }))
    await waitFor(() => expect(mia.api.pacs.saveProfile).toHaveBeenCalledTimes(2))
    expect(mia.api.pacs.saveProfile).toHaveBeenLastCalledWith({
      name: 'Orthanc DIMSE',
      protocol: 'dimse',
      host: '127.0.0.1',
      port: 11112,
      calledAeTitle: 'ORTHANC',
      callingAeTitle: 'MIA_SCU'
    })
    await waitFor(() => expect(usePacsStore.getState().profiles).toHaveLength(2))
    // A newly saved profile becomes the active selection.
    expect(usePacsStore.getState().activeProfileId).toBe('p2')

    // Switch to the DICOMweb profile, then edit it: secret field starts empty and is omitted when unchanged.
    fireEvent.change(within(aside).getByLabelText('選擇 PACS 伺服器'), { target: { value: 'p1' } })
    await waitFor(() => expect(usePacsStore.getState().activeProfileId).toBe('p1'))
    fireEvent.click(within(aside).getByRole('button', { name: '編輯' }))
    expect(within(aside).getByLabelText('名稱')).toHaveValue('Cloud PACS')
    fireEvent.change(within(aside).getByLabelText('名稱'), { target: { value: 'Cloud PACS 2' } })
    fireEvent.click(within(aside).getByRole('button', { name: '儲存設定檔' }))
    await waitFor(() => expect(mia.api.pacs.saveProfile).toHaveBeenCalledTimes(3))
    const editCall = (mia.api.pacs.saveProfile as unknown as ReturnType<typeof vi.fn>).mock.calls[2]?.[0] as Record<string, unknown>
    expect(editCall).toMatchObject({ id: 'p1', name: 'Cloud PACS 2', protocol: 'dicomweb' })
    expect(editCall).not.toHaveProperty('secret')
  })

  it('requires inline confirmation before deleting and switches or clears selection', async () => {
    installMock([webProfile(), dimseProfile()], 'p1')
    const { aside } = await openPacs()
    await waitFor(() => expect(within(aside).getByLabelText('選擇 PACS 伺服器')).toHaveValue('p1'))

    fireEvent.click(within(aside).getByRole('button', { name: '刪除' }))
    const confirm = within(aside).getByRole('alertdialog', { name: '確認刪除伺服器' })
    expect(confirm).toHaveTextContent('確定要刪除「Cloud PACS」嗎？')
    fireEvent.click(within(confirm).getByRole('button', { name: '取消' }))
    expect(mia.api.pacs.deleteProfile).not.toHaveBeenCalled()
    expect(within(aside).queryByRole('alertdialog')).not.toBeInTheDocument()

    fireEvent.click(within(aside).getByRole('button', { name: '刪除' }))
    fireEvent.click(within(aside).getByRole('button', { name: '確認刪除' }))
    await waitFor(() => expect(mia.api.pacs.deleteProfile).toHaveBeenCalledWith('p1'))
    await waitFor(() => expect(usePacsStore.getState().activeProfileId).toBe('d1'))
    expect(within(aside).getByLabelText('選擇 PACS 伺服器')).toHaveValue('d1')
    expect(within(aside).queryByRole('option', { name: /Cloud PACS/ })).not.toBeInTheDocument()

    fireEvent.click(within(aside).getByRole('button', { name: '刪除' }))
    fireEvent.click(within(aside).getByRole('button', { name: '確認刪除' }))
    await waitFor(() => expect(usePacsStore.getState().profiles).toHaveLength(0))
    expect(usePacsStore.getState().activeProfileId).toBeNull()
    await waitFor(() => expect(within(aside).getByText('尚未新增 PACS 伺服器設定。')).toBeInTheDocument())
  })

  it('shows untested status then connection test results with latency or error', async () => {
    installMock([webProfile()], 'p1')
    const { aside, main, sidePane } = await openPacs()
    expect(within(sidePane).getByText('未測試')).toBeInTheDocument()

    const pending = deferred<Awaited<ReturnType<typeof mia.api.pacs.testConnection>>>()
    fns.testConnection = () => pending.promise
    const asideTestButton = within(aside).getByRole('button', { name: '測試連線' })
    fireEvent.click(asideTestButton)
    await waitFor(() => expect(sidePane.querySelector('.conn-state')).toHaveTextContent('測試中…'))
    expect(within(aside).getByRole('button', { name: '測試中…' })).toBeDisabled()
    expect(within(sidePane).getByRole('button', { name: '測試中…' })).toBeDisabled()
    expect(mia.api.pacs.testConnection).toHaveBeenCalledWith('p1')

    await act(async () => {
      pending.resolve({ ok: true, data: { profileId: 'p1', state: 'success', latencyMs: 42 } })
    })
    await waitFor(() => expect(within(sidePane).getByText('連線成功（42 ms）')).toBeInTheDocument())

    fns.testConnection = async () => ({
      ok: true,
      data: { profileId: 'p1', state: 'error', message: 'HTTP 401：驗證失敗' }
    })
    fireEvent.click(within(sidePane).getByRole('button', { name: '測試連線' }))
    await waitFor(() =>
      expect(within(sidePane).getByText('連線失敗：HTTP 401：驗證失敗')).toBeInTheDocument()
    )
    // Main results area is unaffected.
    expect(within(main).getByRole('heading', { name: '查詢結果' })).toBeInTheDocument()
  })
})

describe('PACS DICOMweb query & retrieval UI', () => {
  it('validates query dates, shows loading/empty/error/retry states and keeps results on failure', async () => {
    installMock([webProfile()], 'p1')
    const { aside, main } = await openPacs()
    await waitFor(() => expect(within(aside).getByLabelText('病人姓名')).toBeInTheDocument())

    // Invalid date range is rejected before any IPC call.
    fireEvent.change(within(aside).getByLabelText('開始日期 (YYYYMMDD)'), { target: { value: '20260110' } })
    fireEvent.change(within(aside).getByLabelText('結束日期 (YYYYMMDD)'), { target: { value: '20260101' } })
    fireEvent.click(within(aside).getByRole('button', { name: '查詢 Studies' }))
    await waitFor(() =>
      expect(within(aside).getAllByText('開始日期不可晚於結束日期').length).toBeGreaterThan(0)
    )
    expect(mia.api.pacs.queryStudies).not.toHaveBeenCalled()
    fireEvent.change(within(aside).getByLabelText('開始日期 (YYYYMMDD)'), { target: { value: '' } })
    fireEvent.change(within(aside).getByLabelText('結束日期 (YYYYMMDD)'), { target: { value: '' } })

    // Patient name query with pending state, then results.
    const first = deferred<Awaited<ReturnType<typeof mia.api.pacs.queryStudies>>>()
    fns.queryStudies = vi.fn(() => first.promise)
    fireEvent.change(within(aside).getByLabelText('病人姓名'), { target: { value: 'DOE' } })
    fireEvent.click(within(aside).getByRole('button', { name: '查詢 Studies' }))
    await waitFor(() => expect(within(aside).getByRole('button', { name: '查詢中…' })).toBeDisabled())
    expect(within(main).getByText('查詢中…')).toBeInTheDocument()
    expect(mia.api.pacs.queryStudies).toHaveBeenLastCalledWith('p1', { patientName: 'DOE' })

    await act(async () => {
      first.resolve({ ok: true, data: [sampleStudy(), sampleStudy({ studyInstanceUid: '1.2.840.10008.2', patientName: 'ROE^JANE', studyDate: '20260110', modalities: 'MR', numberOfSeries: 3, numberOfInstances: 9 })] })
    })
    const list = await within(main).findByRole('list', { name: 'PACS Study 查詢結果' })
    expect(within(list).getByText('DOE^JOHN')).toBeInTheDocument()
    expect(within(list).getByText('ROE^JANE')).toBeInTheDocument()
    expect(within(list).getAllByText(/Chest CT/).length).toBeGreaterThanOrEqual(1)
    expect(within(list).getByText(/序列 3 · 影像 9/)).toBeInTheDocument()

    // Empty result shows 查無資料.
    fns.queryStudies = async () => ({ ok: true, data: [] })
    fireEvent.change(within(aside).getByLabelText('病人姓名'), { target: { value: 'NOBODY' } })
    fireEvent.click(within(aside).getByRole('button', { name: '查詢 Studies' }))
    await waitFor(() => expect(within(main).getByText(/查無資料/)).toBeInTheDocument())
    expect(mia.api.pacs.queryStudies).toHaveBeenLastCalledWith('p1', { patientName: 'NOBODY' })

    // Failure keeps the previous results and offers retry with the same query.
    fns.queryStudies = async () => ({ ok: true, data: [sampleStudy()] })
    fireEvent.change(within(aside).getByLabelText('病人姓名'), { target: { value: 'GOOD' } })
    fireEvent.click(within(aside).getByRole('button', { name: '查詢 Studies' }))
    await waitFor(() => expect(within(main).getByText('DOE^JOHN')).toBeInTheDocument())

    const failing = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'HTTP_500', message: 'HTTP 500：伺服器內部錯誤' }
    }))
    fns.queryStudies = failing
    fireEvent.change(within(aside).getByLabelText('病人姓名'), { target: { value: 'BREAK' } })
    fireEvent.click(within(aside).getByRole('button', { name: '查詢 Studies' }))
    const errorBox = await within(main).findByRole('alert')
    expect(errorBox).toHaveTextContent('HTTP 500：伺服器內部錯誤')
    // Previous successful result is still visible beneath the error.
    expect(within(main).getByText('DOE^JOHN')).toBeInTheDocument()
    expect(failing).toHaveBeenCalledWith('p1', { patientName: 'BREAK' })

    // Retry button resends the exact same failed query.
    fns.queryStudies = vi.fn(async () => ({ ok: true, data: [sampleStudy({ patientName: 'RECOVERED^PATIENT' })] }))
    fireEvent.click(within(errorBox).getByRole('button', { name: '重試' }))
    await waitFor(() => expect(within(main).getByText('RECOVERED^PATIENT')).toBeInTheDocument())
    expect((fns.queryStudies as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith('p1', { patientName: 'BREAK' })
    expect(within(main).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('expands studies/series/instances and displays retrieved DICOMweb images in the shared viewer and metadata panel', async () => {
    installMock([webProfile()], 'p1')
    const { aside, main, sidePane } = await openPacs()
    await waitFor(() => expect(within(aside).getByLabelText('病人姓名')).toBeInTheDocument())

    fns.queryStudies = async () => ({ ok: true, data: [sampleStudy()] })
    fns.querySeries = vi.fn(async () => ({ ok: true, data: [sampleSeries()] }))
    fns.queryInstances = vi.fn(async () => ({
      ok: true,
      data: [sampleInstance(), sampleInstance({ sopInstanceUid: '1.2.840.10008.1.1.2', instanceNumber: 2 })]
    }))
    const retrieve = deferred<Awaited<ReturnType<typeof mia.api.pacs.retrieveDicomwebInstance>>>()
    fns.retrieveDicomweb = vi.fn(() => retrieve.promise)

    fireEvent.click(within(aside).getByRole('button', { name: '查詢 Studies' }))
    const studyToggle = await within(main).findByRole('button', { name: /展開 Study DOE\^JOHN/ })
    fireEvent.click(studyToggle)
    await waitFor(() =>
      expect(mia.api.pacs.querySeries).toHaveBeenCalledWith('p1', '1.2.840.10008.1')
    )
    const seriesToggle = await within(main).findByRole('button', { name: /展開 Series CT CT Axial/ })
    fireEvent.click(seriesToggle)
    await waitFor(() =>
      expect(mia.api.pacs.queryInstances).toHaveBeenCalledWith('p1', '1.2.840.10008.1', '1.2.840.10008.1.1')
    )
    expect(await within(main).findByText(/Instance 1/)).toBeInTheDocument()
    expect(within(main).getByText(/Instance 2/)).toBeInTheDocument()

    // Selecting an instance triggers WADO-RS retrieval.
    fireEvent.click(within(main).getByText(/Instance 1/).closest('button') as HTMLElement)
    await waitFor(() =>
      expect(mia.api.pacs.retrieveDicomwebInstance).toHaveBeenCalledWith('p1', {
        studyInstanceUid: '1.2.840.10008.1',
        seriesInstanceUid: '1.2.840.10008.1.1',
        sopInstanceUid: '1.2.840.10008.1.1.1'
      })
    )
    expect(within(main).getByText('擷取 WADO-RS 影像中…')).toBeInTheDocument()

    await act(async () => {
      retrieve.resolve({
        ok: true,
        data: sampleDicomMeta({
          instanceId: 'pacs-inst-1',
          source: 'pacs',
          instanceNumber: 1,
          patientName: 'DOE^JOHN',
          seriesDescription: 'CT Axial',
          studyInstanceUid: '1.2.840.10008.1',
          seriesInstanceUid: '1.2.840.10008.1.1'
        })
      })
    })

    // Viewer pane with tab and shared DICOM viewer HUD.
    const viewerPane = await within(main).findByRole('region', { name: 'PACS 影像檢視' })
    expect(within(viewerPane).getByRole('tab', { name: 'CT Axial #1' })).toHaveAttribute('aria-selected', 'true')
    await waitFor(() => expect(within(viewerPane).getByText(/W:400 \/ L:40/)).toBeInTheDocument())
    expect(within(viewerPane).getByText(/病人：DOE\^JOHN/)).toBeInTheDocument()
    expect(mia.api.dicom.render).toHaveBeenCalledWith({ instanceId: 'pacs-inst-1', frame: 0 })

    // Side pane shows connection status, study/instance summary and metadata tags.
    expect(within(sidePane).getByText('未測試')).toBeInTheDocument()
    expect(within(sidePane).getAllByText('P001', { selector: 'dd' }).length).toBeGreaterThanOrEqual(2)
    expect(within(sidePane).getByText('1.2.840.10008.1.1.1', { selector: 'dd' })).toBeInTheDocument()
    expect(within(sidePane).getByText('0010,0010')).toBeInTheDocument()

    // A failing retrieval reports an error but keeps the prior image and results usable.
    fns.retrieveDicomweb = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'HTTP_404', message: 'HTTP 404：找不到影像' }
    }))
    fireEvent.click(within(main).getByText(/Instance 2/).closest('button') as HTMLElement)
    const retrieveError = await within(main).findByText(/影像擷取失敗：HTTP 404：找不到影像/)
    expect(retrieveError.closest('[role="alert"]')).not.toBeNull()
    expect(within(viewerPane).getByRole('tab', { name: 'CT Axial #1' })).toBeInTheDocument()
    expect(within(viewerPane).getByText(/W:400 \/ L:40/)).toBeInTheDocument()
    expect(within(main).getByText(/Instance 1/)).toBeInTheDocument()

    // Dismissing the error leaves the previous viewer intact.
    fireEvent.click(within(main).getByRole('button', { name: '關閉' }))
    expect(within(main).queryByText(/影像擷取失敗/)).not.toBeInTheDocument()
    expect(within(viewerPane).getByText(/病人：DOE\^JOHN/)).toBeInTheDocument()

    // Closing the last tab removes the viewer pane while results remain.
    fireEvent.click(within(viewerPane).getByRole('button', { name: '關閉 CT Axial #1' }))
    await waitFor(() => expect(within(main).queryByRole('region', { name: 'PACS 影像檢視' })).not.toBeInTheDocument())
    expect(within(main).getByText(/Instance 1/)).toBeInTheDocument()
  })

  it('shows series query errors with retry and resets selection when switching profile', async () => {
    installMock([webProfile(), webProfile({ id: 'p2', name: 'Backup PACS', baseUrl: 'https://backup.example.com/dicomweb' })], 'p1')
    const { aside, main } = await openPacs()
    await waitFor(() => expect(within(aside).getByLabelText('病人姓名')).toBeInTheDocument())

    fns.queryStudies = async () => ({ ok: true, data: [sampleStudy()] })
    fireEvent.click(within(aside).getByRole('button', { name: '查詢 Studies' }))
    const studyToggle = await within(main).findByRole('button', { name: /展開 Study DOE\^JOHN/ })

    fns.querySeries = vi.fn(async () => ({
      ok: false as const,
      error: { code: 'HTTP_500', message: 'Series 查詢失敗' }
    }))
    fireEvent.click(studyToggle)
    const inline = await within(main).findByText(/查詢 Series 失敗：Series 查詢失敗/)
    expect(inline).toBeInTheDocument()

    fns.querySeries = vi.fn(async () => ({ ok: true, data: [sampleSeries()] }))
    fireEvent.click(within(main).getByRole('button', { name: '重試' }))
    await waitFor(() => expect(within(main).getByText(/CT Axial/)).toBeInTheDocument())

    // Switching the active profile clears the selection and viewer tabs.
    fireEvent.change(within(aside).getByLabelText('選擇 PACS 伺服器'), { target: { value: 'p2' } })
    await waitFor(() => expect(mia.api.pacs.setActiveProfile).toHaveBeenCalledWith('p2'))
    await waitFor(() => expect(usePacsStore.getState().studies).toHaveLength(0))
    expect(usePacsStore.getState().activeProfileId).toBe('p2')
    expect(within(aside).getByText('https://backup.example.com/dicomweb')).toBeInTheDocument()
  })
})

describe('PACS DIMSE workflow', () => {
  async function setupDimseWithResults() {
    installMock([dimseProfile()], 'd1')
    const ctx = await openPacs()
    fns.queryStudies = async () => ({ ok: true, data: [sampleStudy()] })
    fns.querySeries = async () => ({ ok: true, data: [sampleSeries()] })
    fns.queryInstances = async () => ({ ok: true, data: [sampleInstance()] })
    const queryButton = within(ctx.aside).getByRole('button', { name: '查詢 Studies' })
    await waitFor(() => expect(within(ctx.aside).getByLabelText('病人姓名')).toBeInTheDocument())
    fireEvent.click(queryButton)
    const studyToggle = await within(ctx.main).findByRole('button', { name: /展開 Study DOE\^JOHN/ })
    fireEvent.click(studyToggle)
    const seriesToggle = await within(ctx.main).findByRole('button', { name: /展開 Series CT CT Axial/ })
    fireEvent.click(seriesToggle)
    await within(ctx.main).findByText(/Instance 1/)
    return ctx
  }

  it('runs C-GET from study results, updates progress counts and opens retrieved instances', async () => {
    const { main, sidePane } = await setupDimseWithResults()

    const retrieve = deferred<Awaited<ReturnType<typeof mia.api.pacs.retrieveDimse>>>()
    fns.retrieveDimse = vi.fn(() => retrieve.promise)

    const getStudyButton = within(main).getByRole('button', { name: 'C-GET 擷取 Study DOE^JOHN' })
    fireEvent.click(getStudyButton)
    await waitFor(() => expect(fns.retrieveDimse).toHaveBeenCalled())
    expect((fns.retrieveDimse as ReturnType<typeof vi.fn>).mock.calls[0]?.slice(0, 3)).toEqual([
      'd1',
      'study',
      '1.2.840.10008.1'
    ])
    // All C-GET buttons are disabled while the transfer runs.
    expect(within(main).getByRole('button', { name: 'C-GET 擷取 Series CT Axial' })).toBeDisabled()
    expect(within(main).getByText(/正在以 C-GET 擷取影像/)).toBeInTheDocument()

    // Main process emits progress events (0/3 → 1/3 → 2/3).
    act(() => {
      mia.emitTransferProgress({
        transferId: 't1',
        profileId: 'd1',
        level: 'study',
        completed: 0,
        remaining: 3,
        failures: 0,
        warnings: 0,
        done: false
      })
    })
    const status = await within(main).findByRole('status', { name: 'DIMSE 擷取狀態' })
    expect(status).toHaveTextContent('已完成 0')
    expect(status).toHaveTextContent('剩餘 3')
    expect(status).toHaveTextContent('失敗 0')

    act(() => {
      mia.emitTransferProgress({
        transferId: 't1',
        profileId: 'd1',
        level: 'study',
        completed: 1,
        remaining: 2,
        failures: 0,
        warnings: 0,
        done: false
      })
    })
    await waitFor(() => expect(within(status).getByText('已完成 1')).toBeInTheDocument())
    expect(within(status).getByText('剩餘 2')).toBeInTheDocument()

    // Progress for other profiles is ignored.
    act(() => {
      mia.emitTransferProgress({
        transferId: 'tx',
        profileId: 'other',
        level: 'study',
        completed: 99,
        remaining: 0,
        failures: 0,
        warnings: 0,
        done: false
      })
    })
    expect(within(status).queryByText('已完成 99')).not.toBeInTheDocument()

    const received = [
      sampleDicomMeta({ instanceId: 'dimse-1', source: 'pacs', sourcePath: '/cache/a.dcm', instanceNumber: 1, patientName: 'DIMSE^PATIENT', seriesDescription: 'CT Axial' }),
      sampleDicomMeta({ instanceId: 'dimse-2', source: 'pacs', sourcePath: '/cache/b.dcm', instanceNumber: 2, patientName: 'DIMSE^PATIENT', seriesDescription: 'CT Axial' }),
      sampleDicomMeta({ instanceId: 'dimse-3', source: 'pacs', sourcePath: '/cache/c.dcm', instanceNumber: 3, patientName: 'DIMSE^PATIENT', seriesDescription: 'CT Axial' })
    ]
    const result: PacsRetrieveResult = { transferId: 't1', instances: received, failures: 0, warnings: 0 }
    await act(async () => {
      retrieve.resolve({ ok: true, data: result })
    })

    await waitFor(() => expect(within(main).getByText(/C-GET 完成：取得 3 張、失敗 0 張/)).toBeInTheDocument())
    expect(within(main).getByRole('heading', { name: '已擷取的影像（3）' })).toBeInTheDocument()
    const openButtons = within(main).getAllByRole('button', { name: /^開啟/ })
    expect(openButtons).toHaveLength(3)
    expect(within(main).getByRole('button', { name: 'C-GET 擷取 Series CT Axial' })).toBeEnabled()

    // Opening a retrieved instance displays it in the shared viewer and side pane metadata.
    fireEvent.click(openButtons[0] as HTMLElement)
    const viewerPane = await within(main).findByRole('region', { name: 'PACS 影像檢視' })
    await waitFor(() => expect(within(viewerPane).getByText(/病人：DIMSE\^PATIENT/)).toBeInTheDocument())
    expect(mia.api.dicom.render).toHaveBeenCalledWith({ instanceId: 'dimse-1', frame: 0 })
    expect(within(sidePane).getByText('0010,0010')).toBeInTheDocument()
  })

  it('reports partial failures with warnings while received images remain viewable', async () => {
    const { main } = await setupDimseWithResults()
    const received = [
      sampleDicomMeta({ instanceId: 'partial-1', source: 'pacs', sourcePath: '/cache/p.dcm', instanceNumber: 1 })
    ]
    fns.retrieveDimse = vi.fn(async () => ({
      ok: true,
      data: {
        transferId: 't2',
        instances: received,
        failures: 2,
        warnings: 1,
        message: '部分子作業失敗：2 張影像未取得'
      }
    }))
    fireEvent.click(within(main).getByRole('button', { name: 'C-GET 擷取 Series CT Axial' }))
    await waitFor(() => expect(fns.retrieveDimse).toHaveBeenCalled())
    const call = (fns.retrieveDimse as ReturnType<typeof vi.fn>).mock.calls[0] as unknown[]
    expect(call.slice(0, 4)).toEqual(['d1', 'series', '1.2.840.10008.1', '1.2.840.10008.1.1'])

    await waitFor(() => expect(within(main).getByText(/C-GET 完成：取得 1 張、失敗 2 張、警示 1/)).toBeInTheDocument())
    expect(within(main).getByText(/部分子作業失敗：2 張影像未取得/)).toBeInTheDocument()
    expect(within(main).getByRole('heading', { name: '已擷取的影像（1）' })).toBeInTheDocument()
    fireEvent.click(within(main).getByRole('button', { name: /^開啟/ }))
    const viewerPane = await within(main).findByRole('region', { name: 'PACS 影像檢視' })
    await waitFor(() => expect(within(viewerPane).getByText(/病人：DOE\^JOHN/)).toBeInTheDocument())
  })

  it('shows timeout errors from C-GET clearly and restores controls', async () => {
    const { main } = await setupDimseWithResults()
    const retrieve = deferred<Awaited<ReturnType<typeof mia.api.pacs.retrieveDimse>>>()
    fns.retrieveDimse = vi.fn(() => retrieve.promise)
    fireEvent.click(within(main).getByRole('button', { name: 'C-GET 擷取 Study DOE^JOHN' }))
    await waitFor(() => expect(fns.retrieveDimse).toHaveBeenCalled())

    await act(async () => {
      mia.emitTransferProgress({
        transferId: 't3',
        profileId: 'd1',
        level: 'study',
        completed: 1,
        remaining: 1,
        failures: 1,
        warnings: 0,
        done: true,
        message: 'C-GET 逾時（10000 ms）'
      })
      retrieve.resolve({
        ok: false,
        error: { code: 'TIMEOUT', message: 'C-GET 逾時（10000 ms），已中止擷取' }
      })
    })
    const alert = await within(main).findByText(/C-GET 逾時（10000 ms），已中止擷取/)
    expect(alert.closest('[role="alert"]')).not.toBeNull()
    expect(usePacsStore.getState().dimseRetrieving).toBe(false)
    expect(within(main).getByRole('button', { name: 'C-GET 擷取 Study DOE^JOHN' })).toBeEnabled()
    expect(within(main).queryByRole('heading', { name: /已擷取的影像/ })).not.toBeInTheDocument()
  })
})

describe('PACS EEG DICOM workflow', () => {
  it('retrieves Waveform into the native viewer and SC preview with 13 frames in the shared viewer', async () => {
    installMock([webProfile()], 'p1')
    const { aside, main, sidePane } = await openPacs()
    await waitFor(() => expect(within(aside).getByLabelText('病人姓名')).toBeInTheDocument())

    const waveformSeries = sampleSeries({
      seriesInstanceUid: '1.2.840.10008.9.1',
      modality: 'EEG',
      seriesDescription: 'Routine Scalp EEG',
      seriesNumber: '1'
    })
    const previewSeries = sampleSeries({
      seriesInstanceUid: '1.2.840.10008.9.2',
      modality: 'OT',
      seriesDescription: 'EEG Preview (Non-Diagnostic)',
      seriesNumber: '2'
    })
    const waveformInstance = sampleInstance({
      seriesInstanceUid: waveformSeries.seriesInstanceUid,
      sopInstanceUid: '1.2.840.10008.9.1.1',
      sopClassUid: '1.2.840.10008.5.1.4.1.1.9.7.1',
      rows: null,
      columns: null,
      instanceNumber: 1
    })
    const previewInstance = sampleInstance({
      seriesInstanceUid: previewSeries.seriesInstanceUid,
      sopInstanceUid: '1.2.840.10008.9.2.1',
      sopClassUid: '1.2.840.10008.5.1.4.1.1.7.2',
      rows: 1200,
      columns: 1600,
      instanceNumber: 1
    })
    fns.queryStudies = async () => ({
      ok: true,
      data: [sampleStudy({ studyDescription: 'Routine Scalp EEG', modalities: 'EEG\\OT' })]
    })
    fns.querySeries = vi.fn(async () => ({ ok: true, data: [waveformSeries, previewSeries] }))
    fns.queryInstances = vi.fn(async (_id: string, _study: string, series: string) => ({
      ok: true,
      data: [series === waveformSeries.seriesInstanceUid ? waveformInstance : previewInstance]
    }))
    const waveformMeta = sampleDicomMeta({
      instanceId: 'pacs-wf-1',
      source: 'pacs',
      sopInstanceUid: waveformInstance.sopInstanceUid,
      sopClassUid: waveformInstance.sopClassUid,
      studyInstanceUid: waveformInstance.studyInstanceUid,
      seriesInstanceUid: waveformInstance.seriesInstanceUid,
      modality: 'EEG',
      seriesDescription: 'Routine Scalp EEG',
      instanceNumber: 1,
      rows: 0,
      columns: 0,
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
    const previewMeta = sampleDicomMeta({
      instanceId: 'pacs-sc-1',
      source: 'pacs',
      sopInstanceUid: previewInstance.sopInstanceUid,
      sopClassUid: previewInstance.sopClassUid,
      studyInstanceUid: previewInstance.studyInstanceUid,
      seriesInstanceUid: previewInstance.seriesInstanceUid,
      modality: 'OT',
      seriesDescription: 'EEG Preview (Non-Diagnostic)',
      instanceNumber: 1,
      rows: 1200,
      columns: 1600,
      numberOfFrames: 13,
      hasPixelData: true,
      hasWaveformData: false
    })
    fns.retrieveDicomweb = vi.fn(async (_id: string, ref: { sopInstanceUid: string }) => ({
      ok: true as const,
      data: ref.sopInstanceUid === waveformInstance.sopInstanceUid ? waveformMeta : previewMeta
    }))
    fns.render = async (request: DicomRenderRequest) => ({
      ok: true,
      data: sampleDicomRender({
        instanceId: request.instanceId,
        frame: request.frame ?? 0,
        frames: 13,
        width: 4,
        height: 4,
        pixels: new Uint8Array(64).fill(128)
      })
    })

    fireEvent.click(within(aside).getByRole('button', { name: '查詢 Studies' }))
    fireEvent.click(await within(main).findByRole('button', { name: /展開 Study DOE\^JOHN/ }))
    await waitFor(() => expect(within(main).getByText(/Routine Scalp EEG/)).toBeInTheDocument())
    expect(within(main).getByText(/EEG Preview \(Non-Diagnostic\)/)).toBeInTheDocument()
    fireEvent.click(within(main).getByRole('button', { name: /展開 Series EEG Routine Scalp EEG/ }))
    await waitFor(() => expect(within(main).getByText(/Instance 1/)).toBeInTheDocument())
    fireEvent.click(within(main).getByText(/Instance 1/).closest('button') as HTMLElement)

    const viewerPane = await within(main).findByRole('region', { name: 'PACS 影像檢視' })
    const waveformViewer = await within(viewerPane).findByRole('region', { name: 'DICOM 波形檢視器' })
    expect(within(waveformViewer).getAllByText(/160 Hz/).length).toBeGreaterThan(0)
    expect(within(waveformViewer).getByRole('img', { name: 'DICOM Waveform 波形畫布' })).toBeInTheDocument()
    await waitFor(() =>
      expect(mia.api.dicom.waveformEnvelope).toHaveBeenCalledWith(
        expect.objectContaining({ instanceId: 'pacs-wf-1', channels: [0], t0: 0 })
      )
    )
    expect(within(viewerPane).queryByRole('img', { name: 'DICOM 影像' })).not.toBeInTheDocument()
    expect(mia.api.dicom.render).not.toHaveBeenCalled()
    expect(within(sidePane).getByRole('region', { name: 'Waveform 摘要' })).toBeInTheDocument()
    expect(within(sidePane).getByText('Fc5')).toBeInTheDocument()

    const previewToggle = within(main).getByRole('button', {
      name: /展開 Series OT EEG Preview/
    })
    fireEvent.click(previewToggle)
    await waitFor(() =>
      expect(within(main).getByRole('button', { name: /收合 Series OT EEG Preview/ })).toHaveAttribute(
        'aria-expanded',
        'true'
      )
    )
    const previewInstanceButton = within(main)
      .getAllByText(/Instance 1/)
      .map((node) => node.closest('button') as HTMLElement)
      .find((button) => button.textContent?.includes('1600×1200')) as HTMLElement
    fireEvent.click(previewInstanceButton)
    await waitFor(() =>
      expect(within(viewerPane).getByText('幀 1/13')).toBeInTheDocument()
    )
    const slider = within(viewerPane).getByLabelText('幀索引') as HTMLInputElement
    expect(slider.max).toBe('12')
    fireEvent.change(slider, { target: { value: '12' } })
    await waitFor(() => expect(within(viewerPane).getByText('幀 13/13')).toBeInTheDocument())
    expect(mia.api.dicom.render).toHaveBeenLastCalledWith({ instanceId: 'pacs-sc-1', frame: 12 })
  })
})
