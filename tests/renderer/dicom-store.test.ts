// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  groupDicomInstances,
  useDicomStore
} from '../../src/renderer/src/store/dicom-store'
import { createMockMia, installMia, removeMia, sampleDicomMeta } from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

beforeEach(() => {
  resetAllStores()
  window.innerWidth = 1440
})

afterEach(() => {
  removeMia()
})

describe('DICOM grouping', () => {
  it('groups by Study → Series → Instance sorted by numbers and dates', () => {
    const metas = [
      sampleDicomMeta({
        instanceId: 'b-1',
        studyInstanceUid: '2.1',
        seriesInstanceUid: '2.1.1',
        patientName: 'ROE^JANE',
        studyDate: '20260110',
        seriesNumber: '1',
        seriesDescription: 'Old Study Series',
        instanceNumber: 1
      }),
      sampleDicomMeta({
        instanceId: 'a-s1-n2',
        studyInstanceUid: '1.1',
        seriesInstanceUid: '1.1.1',
        patientName: 'DOE^JOHN',
        studyDate: '20260115',
        seriesNumber: '2',
        seriesDescription: 'T2',
        modality: 'MR',
        instanceNumber: 2
      }),
      sampleDicomMeta({
        instanceId: 'a-s1-n1',
        studyInstanceUid: '1.1',
        seriesInstanceUid: '1.1.1',
        patientName: 'DOE^JOHN',
        studyDate: '20260115',
        seriesNumber: '2',
        seriesDescription: 'T2',
        modality: 'MR',
        instanceNumber: 1
      }),
      sampleDicomMeta({
        instanceId: 'a-s0-n3',
        studyInstanceUid: '1.1',
        seriesInstanceUid: '1.1.0',
        patientName: 'DOE^JOHN',
        studyDate: '20260115',
        seriesNumber: '1',
        seriesDescription: 'Localizer',
        instanceNumber: 3
      }),
      sampleDicomMeta({
        instanceId: 'a-s1-null',
        studyInstanceUid: '1.1',
        seriesInstanceUid: '1.1.1',
        patientName: 'DOE^JOHN',
        studyDate: '20260115',
        seriesNumber: '2',
        seriesDescription: 'T2',
        modality: 'MR',
        instanceNumber: null
      })
    ]
    const studies = groupDicomInstances(metas)
    expect(studies.map((s) => s.studyInstanceUid)).toEqual(['1.1', '2.1'])
    expect(studies[0]?.patientName).toBe('DOE^JOHN')
    expect(studies[0]?.studyDescription).toBe('Chest CT')
    expect(studies[0]?.series.map((s) => s.seriesDescription)).toEqual(['Localizer', 'T2'])
    expect(studies[0]?.series[0]?.instances.map((i) => i.instanceId)).toEqual(['a-s0-n3'])
    expect(studies[0]?.series[1]?.instances.map((i) => i.instanceId)).toEqual([
      'a-s1-n1',
      'a-s1-n2',
      'a-s1-null'
    ])
    expect(studies[0]?.series[1]?.instances[0]?.instanceNumber).toBe(1)
  })
})

describe('useDicomStore actions', () => {
  it('adds results, dedupes instances and auto-selects the first imported instance', () => {
    const store = useDicomStore.getState()
    const first = sampleDicomMeta({ instanceId: 'i1', studyInstanceUid: 's1', seriesInstanceUid: 's1.1', instanceNumber: 1 })
    const second = sampleDicomMeta({ instanceId: 'i2', studyInstanceUid: 's1', seriesInstanceUid: 's1.1', instanceNumber: 2 })
    store.addResult({ imported: [first, second], errors: [], scanned: 2 })

    let state = useDicomStore.getState()
    expect(state.instances).toHaveLength(2)
    expect(state.selectedStudyUid).toBe('s1')
    expect(state.selectedSeriesUid).toBe('s1.1')
    expect(state.selectedInstanceId).toBe('i1')
    expect(state.expandedStudies.s1).toBe(true)
    expect(state.expandedSeries['s1.1']).toBe(true)
    expect(state.lastImport).toMatchObject({ ok: 2, failed: 0, scanned: 2 })

    // Re-adding the same instance id does not duplicate it.
    state.addResult({ imported: [{ ...first, patientName: 'UPDATED' }], errors: [], scanned: 1 })
    state = useDicomStore.getState()
    expect(state.instances).toHaveLength(2)
    expect(state.instances.find((i) => i.instanceId === 'i1')?.patientName).toBe('UPDATED')
    expect(state.selectedInstanceId).toBe('i1')
  })

  it('selecting a series loads its first instance and selecting instances switches selection', () => {
    useDicomStore.getState().addResult({
      imported: [
        sampleDicomMeta({ instanceId: 'a1', studyInstanceUid: 's1', seriesInstanceUid: 's1.1', instanceNumber: 1 }),
        sampleDicomMeta({ instanceId: 'a2', studyInstanceUid: 's1', seriesInstanceUid: 's1.1', instanceNumber: 2 }),
        sampleDicomMeta({ instanceId: 'b1', studyInstanceUid: 's1', seriesInstanceUid: 's1.2', instanceNumber: 1 }),
        sampleDicomMeta({ instanceId: 'c1', studyInstanceUid: 's2', seriesInstanceUid: 's2.1', instanceNumber: 1 })
      ],
      errors: [],
      scanned: 4
    })
    const state = useDicomStore.getState()
    state.selectSeries('s1', 's1.1')
    expect(useDicomStore.getState().selectedInstanceId).toBe('a1')
    expect(useDicomStore.getState().selectedSeriesUid).toBe('s1.1')

    state.selectInstance('a2')
    expect(useDicomStore.getState().selectedInstanceId).toBe('a2')
    expect(useDicomStore.getState().selectedStudyUid).toBe('s1')
    expect(useDicomStore.getState().selectedSeriesUid).toBe('s1.1')

    state.selectInstance('c1')
    expect(useDicomStore.getState().selectedStudyUid).toBe('s2')
    expect(useDicomStore.getState().selectedSeriesUid).toBe('s2.1')
    expect(useDicomStore.getState().expandedStudies.s2).toBe(true)

    // Unknown instance id is ignored.
    state.selectInstance('does-not-exist')
    expect(useDicomStore.getState().selectedInstanceId).toBe('c1')
  })

  it('toggles study and series expansion and stores error summaries', () => {
    useDicomStore.getState().addResult({
      imported: [sampleDicomMeta({ instanceId: 'x1', studyInstanceUid: 'sx', seriesInstanceUid: 'sx.1' })],
      errors: [{ path: '/bad.dcm', message: '不是有效的 DICOM 檔案' }],
      scanned: 2
    })
    expect(useDicomStore.getState().lastImport).toMatchObject({ ok: 1, failed: 1 })
    expect(useDicomStore.getState().lastImport?.errors[0]?.path).toBe('/bad.dcm')

    useDicomStore.getState().toggleStudy('sx')
    expect(useDicomStore.getState().expandedStudies.sx).toBe(false)
    useDicomStore.getState().toggleStudy('sx')
    expect(useDicomStore.getState().expandedStudies.sx).toBe(true)
    useDicomStore.getState().toggleSeries('sx.1')
    expect(useDicomStore.getState().expandedSeries['sx.1']).toBe(false)
    useDicomStore.getState().toggleSeries('sx.1')
    expect(useDicomStore.getState().expandedSeries['sx.1']).toBe(true)
    useDicomStore.getState().clearImportSummary()
    expect(useDicomStore.getState().lastImport).toBeNull()
  })

  it('importPaths uses the bridge and reports failures as toasts', async () => {
    const mia = createMockMia()
    const fns = (mia.api as unknown as { __renderFns: Record<string, unknown> }).__renderFns
    installMia(mia.api)
    fns.importPaths = async () => ({ ok: false as const, error: { code: 'X', message: '匯入失敗' } })
    await useDicomStore.getState().importPaths(['/data/a.dcm'])
    expect(mia.api.dicom.importPaths).toHaveBeenCalledWith(['/data/a.dcm'])
    expect(useDicomStore.getState().instances).toHaveLength(0)
  })
})
