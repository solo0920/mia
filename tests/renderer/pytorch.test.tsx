// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/renderer/src/App'
import { useAppStore } from '../../src/renderer/src/store/app-store'
import { usePyTorchStore } from '../../src/renderer/src/store/pytorch-store'
import {
  BUILTIN_TRAINING_PRESET_LABEL,
  loadTrainingPresets
} from '../../src/renderer/src/lib/pytorch-workbench'
import type { PyTorchModelOverview } from '../../src/shared/types'
import {
  createMockMia,
  installCanvasMock,
  installMia,
  mockFns,
  removeMia,
  sampleComparisonReport,
  sampleEvaluationReport,
  samplePyTorchAnalysis,
  samplePyTorchModel,
  samplePyTorchOverview,
  samplePyTorchRecord,
  samplePyTorchSource,
  sampleTrainingJob,
  sampleWorkbenchContext,
  setWindowWidth,
  uninstallCanvasMock
} from './helpers/mock-mia'
import { resetAllStores } from './helpers/reset'

beforeEach(() => {
  resetAllStores()
  setWindowWidth(1440)
  installCanvasMock()
})

afterEach(() => {
  cleanup()
  removeMia()
  uninstallCanvasMock()
})

async function renderHydrated(mia = createMockMia()) {
  installMia(mia.api)
  const utils = render(<App />)
  await waitFor(() => expect(useAppStore.getState().hydrated).toBe(true))
  return { ...utils, mia }
}

async function openPyTorch(mia = createMockMia()) {
  const rendered = await renderHydrated(mia)
  const nav = screen.getByRole('navigation', { name: '模組導覽' })
  fireEvent.click(within(nav).getByRole('button', { name: 'PyTorch' }))
  await waitFor(() => expect(usePyTorchStore.getState().overview).not.toBeNull())
  await waitFor(() => expect(usePyTorchStore.getState().source).not.toBeNull())
  return rendered
}

describe('PyTorch model workbench', () => {
  it('adds a PyTorch nav button with description and switches the three panes', async () => {
    const { mia } = await openPyTorch()
    const nav = screen.getByRole('navigation', { name: '模組導覽' })
    const button = within(nav).getByRole('button', { name: 'PyTorch' })
    expect(button).toHaveAttribute('aria-current', 'page')
    expect(mia.api.pytorch.overview).toHaveBeenCalled()
    expect(mia.api.pytorch.getSource).toHaveBeenCalledWith('eegnet')

    const aside = screen.getByRole('complementary', { name: '模組面板' })
    expect(within(aside).getByRole('heading', { name: 'PyTorch 模型' })).toBeInTheDocument()
    const recordList = within(aside).getByRole('list', { name: '模型製作記錄' })
    expect(within(recordList).getByText('EEGNet')).toBeInTheDocument()
    expect(within(recordList).getByText('baseline-v1')).toBeInTheDocument()
    expect(within(recordList).getByText('smoke-real')).toBeInTheDocument()

    const main = screen.getByRole('main')
    expect(within(main).getByRole('heading', { name: 'PyTorch 模型工作台' })).toBeInTheDocument()
    const codeRegion = within(main).getByRole('region', { name: '模型原始碼' })
    expect(codeRegion).toHaveTextContent('class')
    expect(codeRegion).toHaveTextContent('EEGNet')
    expect(codeRegion.querySelector('[data-token-type="keyword"]')?.textContent).toBe('import')
    expect(codeRegion.querySelector('[data-token-type="comment"]')?.textContent).toContain('# Flatten features')

    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    expect(within(sidePane).getByRole('heading', { name: '模型概要' })).toBeInTheDocument()
    expect(within(sidePane).getByText('EEG 運動想像分類')).toBeInTheDocument()
    expect(within(sidePane).getAllByText('EEGNet').length).toBeGreaterThan(0)
    expect(within(sidePane).getByText('平均驗證準確率')).toBeInTheDocument()
    expect(within(sidePane).getByText('0.5375')).toBeInTheDocument()
  })

  it('removes the context strip and moves model header metadata into a title hover tooltip', async () => {
    await openPyTorch()
    const main = screen.getByRole('main')
    expect(main.querySelector('.pytorch-context-strip')).toBeNull()
    expect(screen.queryByLabelText('目前工作台狀態')).not.toBeInTheDocument()
    expect(main.querySelector('.pytorch-header-meta')).toBeNull()
    expect(screen.queryByText(/主題設定已移至/)).not.toBeInTheDocument()
    expect(screen.queryByText(/記錄 baseline-v1/)).not.toBeInTheDocument()

    const heading = within(main).getByRole('heading', { name: 'PyTorch 模型工作台' })
    expect(heading).toHaveClass('pytorch-has-tooltip')
    expect(heading).not.toHaveAttribute('aria-describedby')
    fireEvent.mouseEnter(heading)
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip).toHaveTextContent(
      'EEGNet · 0.1.0 · backend/training/eegnet.py · 記錄 baseline-v1（2026-12-20）'
    )
    expect(heading).toHaveAttribute('aria-describedby', tooltip.id)
    fireEvent.mouseLeave(heading)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    expect(heading).not.toHaveAttribute('aria-describedby')

    // Keyboard focus and Escape follow the same tooltip behavior.
    fireEvent.focus(heading)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('backend/training/eegnet.py')
    fireEvent.keyDown(heading, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    fireEvent.blur(heading)
  })

  it('selects a record in the aside and updates the side pane summary', async () => {
    await openPyTorch()
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    const smoke = within(aside).getByRole('button', { name: /smoke-real/ })
    fireEvent.click(smoke)
    expect(usePyTorchStore.getState().selectedRecordId).toBe('smoke-real')
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    await waitFor(() => expect(within(sidePane).getAllByText('smoke-real').length).toBeGreaterThan(0))
    const metrics = within(sidePane).getByRole('region', { name: '製作記錄指標' })
    expect(within(metrics).getByText('KFold 數')).toBeInTheDocument()
    expect(within(metrics).getByText('2')).toBeInTheDocument()
  })

  it('reloads the model catalog from the refresh button and shows empty states', async () => {
    const emptyOverview: PyTorchModelOverview = samplePyTorchOverview({ models: [] })
    const mia = createMockMia({ pytorchOverview: emptyOverview })
    await renderHydrated(mia)
    fireEvent.click(within(screen.getByRole('navigation', { name: '模組導覽' })).getByRole('button', { name: 'PyTorch' }))
    await waitFor(() => expect(screen.getByText('尚未找到 PyTorch 模型')).toBeInTheDocument())
    expect(screen.getByText(/backend\.pytorch_models scaffold/)).toBeInTheDocument()
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    expect(within(sidePane).getByRole('heading', { name: '模型概要' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: '模型原始碼' })).not.toBeInTheDocument()
  })

  it('shows source errors and retries', async () => {
    const mia = createMockMia()
    let failOnce = true
    const fns = mockFns(mia.api) as { pytorchGetSource?: (modelId: string) => Promise<unknown> }
    fns.pytorchGetSource = async (modelId: string) => {
      if (failOnce) {
        failOnce = false
        return { ok: false, error: { code: 'SOURCE_NOT_FOUND', message: '找不到模型原始碼' } }
      }
      return { ok: true, data: samplePyTorchSource({ modelId }) }
    }
    await renderHydrated(mia)
    fireEvent.click(within(screen.getByRole('navigation', { name: '模組導覽' })).getByRole('button', { name: 'PyTorch' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('找不到模型原始碼'))
    fireEvent.click(screen.getByRole('button', { name: '重試' }))
    await waitFor(() => expect(screen.getByRole('region', { name: '模型原始碼' })).toBeInTheDocument())
  })

  it('renders multiple models and supports switching model source', async () => {
    const second = samplePyTorchModel({
      id: 'convnext',
      name: 'ConvNext EEG',
      version: '0.2.0',
      task: '睡眠分期',
      sourcePath: 'models/convnext/model.py',
      sourceName: 'model.py',
      records: [
        samplePyTorchRecord({ id: 'draft-1', title: '草稿 v1', status: 'draft', metrics: [] })
      ],
      latestRecordId: 'draft-1'
    })
    const overview = samplePyTorchOverview({ models: [samplePyTorchModel(), second] })
    const mia = createMockMia({
      pytorchOverview: overview,
      pytorchSource: samplePyTorchSource()
    })
    const fns = mockFns(mia.api) as { pytorchGetSource?: (modelId: string) => Promise<unknown> }
    fns.pytorchGetSource = async (modelId: string) =>
      modelId === 'convnext'
        ? { ok: true, data: samplePyTorchSource({ modelId, path: 'models/convnext/model.py', name: 'model.py', content: 'class ConvNext(nn.Module):\n    pass\n' }) }
        : { ok: true, data: samplePyTorchSource({ modelId }) }
    await openPyTorch(mia)
    const aside = screen.getByRole('complementary', { name: '模組面板' })
    fireEvent.click(within(aside).getByRole('button', { name: /ConvNext EEG/ }))
    await waitFor(() => expect(usePyTorchStore.getState().source?.modelId).toBe('convnext'))
    expect(screen.getByRole('main')).toHaveTextContent('ConvNext')
    await act(async () => {
      fireEvent.click(within(screen.getByRole('navigation', { name: '模組導覽' })).getByRole('button', { name: '首頁' }))
    })
    fireEvent.click(within(screen.getByRole('navigation', { name: '模組導覽' })).getByRole('button', { name: 'PyTorch' }))
    expect(usePyTorchStore.getState().selectedModelId).toBe('convnext')
  })

  it('analyzes the whole file on open and shows explanatory tooltips when hovering code blocks', async () => {
    const mia = createMockMia()
    await openPyTorch(mia)
    await waitFor(() => expect(usePyTorchStore.getState().analysis).not.toBeNull())
    expect(mia.api.pytorch.analyzeSource).toHaveBeenCalledWith('eegnet', 'b'.repeat(64))
    const codeRegion = within(screen.getByRole('main')).getByRole('region', { name: '模型原始碼' })
    const status = within(screen.getByRole('main')).getByRole('status', { name: '原始碼分析狀態' })
    expect(status).toHaveTextContent(/已分析並儲存 tooltip 快取/)
    expect(status).toHaveTextContent(/5 個程式碼區塊|程式碼區塊/) 

    const lines = Array.from(codeRegion.querySelectorAll('.pytorch-code-line')) as HTMLElement[]
    const classLine = lines.find((line) => line.textContent?.includes('class EEGNet'))!
    expect(classLine).toHaveAttribute('data-block-id')
    expect(classLine).toHaveAttribute('tabindex', '0')
    fireEvent.mouseEnter(classLine)
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip).toHaveTextContent('模型類別 EEGNet')
    expect(tooltip).toHaveTextContent('設計意義')
    expect(tooltip).toHaveTextContent('用途')
    expect(tooltip).toHaveTextContent('nn.Module')
    expect(tooltip).toHaveTextContent('雙擊此區塊可進入編輯模式')
    expect(classLine).toHaveAttribute('aria-describedby', tooltip.id)

    fireEvent.mouseLeave(classLine)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    const classifierLine = lines.find((line) => line.textContent?.includes('nn.Linear'))!
    fireEvent.mouseEnter(classifierLine)
    const classifierTip = await screen.findByRole('tooltip')
    expect(classifierTip).toHaveTextContent('分類頭')
    expect(classifierTip).toHaveTextContent('nn.Linear')
    expect(classifierTip).toHaveTextContent(/logits/)
    fireEvent.keyDown(classifierLine, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    // Keyboard focus shows the same block explanation and blur hides it.
    fireEvent.focus(classLine)
    expect(await screen.findByRole('tooltip')).toHaveTextContent('模型類別 EEGNet')
    fireEvent.blur(classLine)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('positions the tooltip to the right of the cursor and keeps the hovered line unobstructed', async () => {
    const mia = createMockMia()
    await openPyTorch(mia)
    await waitFor(() => expect(usePyTorchStore.getState().analysis).not.toBeNull())
    const codeRegion = within(screen.getByRole('main')).getByRole('region', { name: '模型原始碼' })
    // The old native title tooltip appeared near the pointer and could cover
    // neighboring lines; explanations now use only the positioned custom tooltip.
    expect(codeRegion).not.toHaveAttribute('title')

    const lines = Array.from(codeRegion.querySelectorAll('.pytorch-code-line')) as HTMLElement[]
    const classifierLine = lines.find((line) => line.textContent?.includes('nn.Linear'))!
    const middleLineRect = {
      left: 80,
      right: 900,
      top: 300,
      bottom: 322,
      width: 820,
      height: 22,
      x: 80,
      y: 300,
      toJSON: () => ({})
    } as DOMRect
    classifierLine.getBoundingClientRect = () => middleLineRect

    // Hovering with the pointer at x=500 shows the tooltip to its right and
    // vertically below the hovered line (top starts after the line's bottom).
    fireEvent.mouseEnter(classifierLine, { clientX: 500, clientY: 310 })
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip).toHaveAttribute('data-horizontal', 'right')
    expect(tooltip).toHaveAttribute('data-vertical', 'below')
    expect(tooltip.style.left).toBe('514px')
    expect(tooltip.style.top).toBe('336px')
    expect(tooltip.style.bottom).toBe('')
    expect(tooltip.style.width).toBe('420px')
    const tooltipLeft = Number.parseFloat(tooltip.style.left)
    const tooltipTop = Number.parseFloat(tooltip.style.top)
    expect(tooltipLeft).toBeGreaterThan(500)
    expect(tooltipLeft).toBeGreaterThanOrEqual(500 + 14)
    expect(tooltipTop).toBeGreaterThanOrEqual(middleLineRect.bottom + 14)
    expect(tooltipTop).toBeGreaterThan(middleLineRect.bottom)

    // Moving along the line keeps the tooltip to the right of the cursor.
    fireEvent.mouseMove(classifierLine, { clientX: 700, clientY: 314 })
    expect(tooltip.style.left).toBe('714px')
    expect(tooltip.style.top).toBe('336px')
    expect(Number.parseFloat(tooltip.style.left)).toBeGreaterThan(700)
    expect(Number.parseFloat(tooltip.style.top)).toBeGreaterThan(middleLineRect.bottom)

    // Near the bottom edge the tooltip flips above the line, so its bottom
    // edge is still above the hovered line's top edge (no overlap either way).
    const bottomLineRect = { ...middleLineRect, top: 650, bottom: 672, y: 650 } as DOMRect
    classifierLine.getBoundingClientRect = () => bottomLineRect
    fireEvent.mouseMove(classifierLine, { clientX: 640, clientY: 660 })
    await waitFor(() => expect(tooltip.style.bottom).toBe('132px'))
    expect(tooltip).toHaveAttribute('data-vertical', 'above')
    expect(tooltip.style.top).toBe('')
    expect(tooltip.style.left).toBe('654px')
    const tooltipBottom = 768 - Number.parseFloat(tooltip.style.bottom)
    expect(tooltipBottom).toBeLessThanOrEqual(bottomLineRect.top - 14)
    expect(tooltipBottom).toBeLessThan(bottomLineRect.top)
    expect(tooltip.style.maxHeight).toBe('628px')
  })

  it('reports cache hits from the persisted analysis cache and can re-run analysis', async () => {
    const mia = createMockMia()
    const fns = mockFns(mia.api) as {
      pytorchAnalyzeSource?: (modelId: string, sha?: string) => Promise<unknown>
    }
    const source = samplePyTorchSource()
    fns.pytorchAnalyzeSource = async (modelId, sha) => ({
      ok: true,
      data: samplePyTorchAnalysis(source, {
        modelId,
        sourceSha256: sha ?? source.sha256,
        cacheHit: true
      })
    })
    await openPyTorch(mia)
    await waitFor(() =>
      expect(screen.getByRole('status', { name: '原始碼分析狀態' })).toHaveTextContent(
        '分析快取命中（沿用已儲存 tooltip）'
      )
    )
    expect(within(screen.getByRole('main')).getByRole('button', { name: '重新分析' })).toBeEnabled()
  })

  it('enters edit mode on double click, saves edited source and returns to source view', async () => {
    const mia = createMockMia()
    await openPyTorch(mia)
    await waitFor(() => expect(usePyTorchStore.getState().analysis).not.toBeNull())
    const main = screen.getByRole('main')
    const codeRegion = within(main).getByRole('region', { name: '模型原始碼' })
    fireEvent.doubleClick(codeRegion)

    const textarea = (await within(main).findByLabelText('編輯模型原始碼內容')) as HTMLTextAreaElement
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    expect(usePyTorchStore.getState().mode).toBe('edit')
    expect(within(main).getByRole('tab', { name: /編輯原始碼/ })).toHaveAttribute('aria-selected', 'true')
    expect(textarea.value).toContain('class EEGNet(nn.Module):')
    const original = textarea.value
    expect(textarea.value.trimEnd()).toBe(original.trimEnd())

    // Editing keeps syntax highlighting in an overlay aligned with the textarea.
    const highlightLayer = main.querySelector('.pytorch-editor-highlight') as HTMLElement
    expect(highlightLayer).toBeInTheDocument()
    expect(highlightLayer).toHaveAttribute('aria-hidden', 'true')
    expect(highlightLayer.querySelectorAll('[data-token-type="keyword"]').length).toBeGreaterThan(0)
    expect(highlightLayer.querySelector('[data-token-type="keyword"]')).toHaveTextContent(/import|class|def/)
    expect(highlightLayer.querySelector('[data-token-type="string"]')).toBeInTheDocument()
    expect(highlightLayer.querySelectorAll('.pytorch-editor-line')).toHaveLength(textarea.value.split('\n').length)

    // Highlight overlay and line-number gutter follow textarea scrolling.
    textarea.scrollTop = 120
    textarea.scrollLeft = 24
    fireEvent.scroll(textarea)
    expect(highlightLayer.scrollTop).toBe(120)
    expect(highlightLayer.scrollLeft).toBe(24)
    expect((main.querySelector('.pytorch-editor-gutter') as HTMLElement).scrollTop).toBe(120)

    fireEvent.change(textarea, { target: { value: `${original.trimEnd()}\n\n# edited in workbench\n` } })
    expect(within(main).getByText('未儲存變更')).toBeInTheDocument()
    const comments = Array.from(highlightLayer.querySelectorAll('[data-token-type="comment"]'))
    expect(comments.some((comment) => comment.textContent?.includes('# edited in workbench'))).toBe(true)
    expect(highlightLayer.querySelectorAll('.pytorch-editor-line')).toHaveLength(textarea.value.split('\n').length)

    // Live block analysis is moved from an inline aside to the right side pane.
    expect(main.querySelector('.pytorch-inline-analysis')).toBeNull()
    expect(within(main).queryByRole('complementary', { name: '即時程式碼解析' })).not.toBeInTheDocument()
    const liveAnalysis = within(sidePane).getByRole('region', { name: '即時程式碼解析' })
    expect(liveAnalysis).toHaveTextContent('即時程式碼解析')
    expect(liveAnalysis).toHaveTextContent(/個區塊/)
    expect(liveAnalysis).toHaveTextContent(/種 API/)
    expect(within(sidePane).getByRole('list', { name: '解析出的程式碼區塊' })).toBeInTheDocument()

    // Clicking a block in the side pane moves the editor caret to that block's line.
    const forwardButton = within(liveAnalysis).getByRole('button', { name: /前向傳播（forward）/ })
    fireEvent.click(forwardButton)
    const forwardOffset = textarea.value.indexOf('    def forward')
    await waitFor(() => expect(textarea.selectionStart).toBe(forwardOffset))
    expect(usePyTorchStore.getState().editSelectedBlockId).toBeTruthy()
    expect(await within(liveAnalysis).findByRole('region', { name: '所選區塊說明' })).toHaveTextContent('forward')

    fireEvent.click(within(main).getByRole('button', { name: '儲存變更' }))
    await waitFor(() => expect(mia.api.pytorch.saveSource).toHaveBeenCalledTimes(1))
    expect(mia.api.pytorch.saveSource).toHaveBeenCalledWith({
      modelId: 'eegnet',
      content: expect.stringContaining('# edited in workbench'),
      expectedSha256: 'b'.repeat(64)
    })
    await waitFor(() => expect(usePyTorchStore.getState().source?.content).toContain('# edited in workbench'))
    expect(usePyTorchStore.getState().source?.sha256).not.toBe('b'.repeat(64))
    await waitFor(() => expect(within(main).getByText(/已儲存於/)).toBeInTheDocument())
    expect(usePyTorchStore.getState().mode).toBe('edit')

    // A second save returns to the highlighted source view and re-runs cached analysis.
    fireEvent.change(textarea, { target: { value: `${textarea.value}\n# second edit\n` } })
    fireEvent.click(within(main).getByRole('button', { name: '儲存並返回檢視' }))
    await waitFor(() => expect(usePyTorchStore.getState().mode).toBe('view'))
    await waitFor(() => expect(within(main).getByRole('region', { name: '模型原始碼' })).toBeInTheDocument())
    await waitFor(() => expect(within(sidePane).getByRole('heading', { name: '模型概要' })).toBeInTheDocument())
    expect(within(sidePane).queryByRole('region', { name: '即時程式碼解析' })).not.toBeInTheDocument()
    expect(mia.api.pytorch.saveSource).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(usePyTorchStore.getState().analysis?.sourceSha256).toBe(usePyTorchStore.getState().source?.sha256))
  })

  it('provides searchable PyTorch snippets that insert at the caret and update syntax highlighting', async () => {
    const mia = createMockMia()
    await openPyTorch(mia)
    const main = screen.getByRole('main')
    fireEvent.doubleClick(within(main).getByRole('region', { name: '模型原始碼' }))
    const textarea = (await within(main).findByLabelText('編輯模型原始碼內容')) as HTMLTextAreaElement
    const original = textarea.value
    textarea.focus()
    textarea.setSelectionRange(original.length, original.length)

    const toggle = within(main).getByRole('button', { name: 'PyTorch Snippets' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const panel = await within(main).findByRole('region', { name: 'PyTorch Snippets' })
    const search = within(panel).getByRole('searchbox', { name: '搜尋 PyTorch Snippets' })
    expect(within(panel).getByRole('button', { name: '插入片段：nn.Conv2d 時間卷積' })).toBeInTheDocument()
    expect(within(panel).getByRole('button', { name: '插入片段：安全載入 checkpoint（weights_only）' })).toBeInTheDocument()
    expect(panel).toHaveTextContent('卷積與特徵層')
    expect(panel).toHaveTextContent('推論與儲存')

    fireEvent.change(search, { target: { value: 'sequential 特徵區塊' } })
    expect(within(panel).getByRole('button', { name: '插入片段：nn.Sequential 特徵區塊' })).toBeInTheDocument()
    expect(within(panel).queryByRole('button', { name: '插入片段：nn.Conv2d 時間卷積' })).not.toBeInTheDocument()

    fireEvent.click(within(panel).getByRole('button', { name: '插入片段：nn.Sequential 特徵區塊' }))
    await waitFor(() => expect(usePyTorchStore.getState().draft).toContain('self.block = nn.Sequential('))
    const updated = usePyTorchStore.getState().draft
    expect(updated.startsWith(original)).toBe(true)
    expect(updated).toContain('self.block = nn.Sequential(\n    nn.Conv2d(1, F1, (1, kernel_length)')
    expect(updated).toContain('    nn.Dropout(dropout),\n)')
    expect(within(main).queryByRole('region', { name: 'PyTorch Snippets' })).not.toBeInTheDocument()
    expect(within(main).getByText('未儲存變更')).toBeInTheDocument()
    const highlightLayer = main.querySelector('.pytorch-editor-highlight') as HTMLElement
    expect(highlightLayer).toHaveTextContent('self.block = nn.Sequential(')
    expect(highlightLayer).toHaveTextContent('nn.Dropout(dropout)')
    expect(highlightLayer.querySelectorAll('.pytorch-editor-line')).toHaveLength(updated.split('\n').length)
    const keywordTokensAfterInsert = highlightLayer.querySelectorAll('[data-token-type="keyword"]').length
    expect(keywordTokensAfterInsert).toBeGreaterThan(0)

    // Empty search state and close control.
    fireEvent.click(within(main).getByRole('button', { name: 'PyTorch Snippets' }))
    const reopened = await within(main).findByRole('region', { name: 'PyTorch Snippets' })
    fireEvent.change(within(reopened).getByRole('searchbox', { name: '搜尋 PyTorch Snippets' }), {
      target: { value: 'no-such-pytorch-snippet' }
    })
    expect(within(reopened).getByText(/找不到符合/)).toBeInTheDocument()
    fireEvent.click(within(main).getByRole('button', { name: '關閉 PyTorch Snippets' }))
    expect(main.querySelector('#pytorch-snippet-panel')).toBeNull()
  })

  it('delivers source to backend training, shows job history in the right side pane and moves to acceptance', async () => {
    const mia = createMockMia({ pytorchWorkbenchContext: sampleWorkbenchContext() })
    await openPyTorch(mia)
    const main = screen.getByRole('main')
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    expect(within(sidePane).getByRole('heading', { name: '模型概要' })).toBeInTheDocument()
    fireEvent.click(within(main).getByRole('tab', { name: '後端訓練' }))
    await waitFor(() => expect(within(main).getByRole('heading', { name: '交付後端執行訓練' })).toBeInTheDocument())
    await waitFor(() => expect(mia.api.pytorch.workbenchContext).toHaveBeenCalled())
    expect(within(main).getByLabelText('訓練資料集')).toHaveValue('eegmmidb@1.0.0')

    // Dataset description paragraph became a tooltip on the section heading.
    const datasetHeading = within(main).getByRole('heading', { name: '訓練資料集（實際 EEG）' })
    expect(datasetHeading).toHaveClass('pytorch-has-tooltip')
    expect(within(main).queryByText(/從後端資料根目錄讀取實際 EEG/)).not.toBeInTheDocument()
    fireEvent.mouseEnter(datasetHeading)
    const infoTooltip = await screen.findByRole('tooltip')
    expect(infoTooltip).toHaveTextContent(
      '從後端資料根目錄讀取實際 EEG，依受試者排序切分；保留 test 受試者只供驗收，不進訓練 worker。'
    )
    expect(datasetHeading).toHaveAttribute('aria-describedby', infoTooltip.id)
    fireEvent.mouseLeave(datasetHeading)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    // Model name is merged into the hyperparameter heading; description became a heading tooltip.
    const configHeading = within(main).getByRole('heading', { name: /模型與訓練超參數/ })
    expect(configHeading).toHaveTextContent('模型名稱')
    expect(configHeading).toHaveTextContent('EEGNet')
    expect(configHeading).toHaveTextContent('v0.1.0')
    expect(configHeading).toHaveClass('pytorch-has-tooltip')
    expect(within(main).queryByText(/後端會先以 AST 白名單驗證原始碼/)).not.toBeInTheDocument()
    fireEvent.mouseEnter(configHeading)
    const configTooltip = await screen.findByRole('tooltip')
    expect(configTooltip).toHaveTextContent(
      '後端會先以 AST 白名單驗證原始碼，再於獨立 worker 程序載入模型；資料僅使用 train／validation 受試者，前處理統計只在 train 上 fit，checkpoint 與 model.py 快照一併保存。'
    )
    expect(configHeading).toHaveAttribute('aria-describedby', configTooltip.id)
    fireEvent.mouseLeave(configHeading)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    // The visible dataset label was removed; hovering the select shows it as a tooltip.
    const datasetSelect = within(main).getByLabelText('訓練資料集')
    const datasetSelectField = datasetSelect.closest('.pytorch-dataset-select') as HTMLElement
    expect(datasetSelectField.querySelector('span')).toBeNull()
    fireEvent.mouseEnter(datasetSelect)
    const selectTooltip = await screen.findByRole('tooltip')
    expect(selectTooltip).toHaveTextContent(
      '資料集：選擇後端資料根目錄中的實際 EEG 資料集，決定 train／validation／保留 test 切分。'
    )
    expect(datasetSelect).toHaveAttribute('aria-describedby', selectTooltip.id)
    fireEvent.mouseLeave(datasetSelect)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    // Dataset section uses split cards for train / validation / reserved test.
    const trainCard = within(main).getByLabelText('訓練受試者 train')
    expect(within(trainCard).getByText('7 位')).toBeInTheDocument()
    for (const subject of ['S001', 'S002', 'S003', 'S004', 'S005', 'S006', 'S007']) {
      expect(within(trainCard).getByText(subject)).toBeInTheDocument()
    }
    const validationCard = within(main).getByLabelText('驗證受試者 validation')
    expect(within(validationCard).getByText('1 位')).toBeInTheDocument()
    expect(within(validationCard).getByText('S008')).toBeInTheDocument()
    const testCard = within(main).getByLabelText('保留 test 受試者')
    expect(within(testCard).getByText('保留 test（驗收）')).toBeInTheDocument()
    expect(within(testCard).getByText('2 位')).toBeInTheDocument()
    expect(within(testCard).getByText('S009')).toBeInTheDocument()
    expect(within(testCard).getByText('S010')).toBeInTheDocument()
    expect(within(testCard).getByText('訓練 worker 不會讀取')).toBeInTheDocument()

    // Job history moved out of main into the right side pane.
    expect(main.querySelector('.pytorch-jobs-panel')).toBeNull()
    expect(within(main).queryByRole('region', { name: '後端訓練歷史' })).not.toBeInTheDocument()
    const history = await within(sidePane).findByRole('region', { name: '後端訓練歷史' })
    expect(within(sidePane).getByRole('heading', { name: '後端訓練歷史' })).toBeInTheDocument()
    expect(within(sidePane).queryByRole('heading', { name: '模型概要' })).not.toBeInTheDocument()
    expect(history).toHaveTextContent('0 筆 · 0 筆完成')
    expect(history).toHaveTextContent('尚無後端訓練工作')

    // Hyperparameters accept both slider and number input and stay in sync.
    const epochsSlider = within(main).getByLabelText('訓練 epochs 滑桿') as HTMLInputElement
    expect(epochsSlider.type).toBe('range')
    expect(epochsSlider).toHaveValue('30')
    expect(within(main).getByLabelText('訓練 epochs')).toHaveValue(30)
    fireEvent.change(epochsSlider, { target: { value: '5' } })
    expect(within(main).getByLabelText('訓練 epochs')).toHaveValue(5)
    const epochsField = epochsSlider.closest('.pytorch-config-field') as HTMLElement
    expect(within(epochsField).getByText('5')).toHaveClass('pytorch-config-value')
    fireEvent.change(within(main).getByLabelText('訓練 epochs'), { target: { value: '3' } })
    expect(epochsSlider).toHaveValue('3')
    expect(within(epochsField).getByText('3')).toHaveClass('pytorch-config-value')
    expect(within(main).getByLabelText('Batch size')).toHaveValue(32)
    expect(within(main).getByLabelText('Dropout')).toHaveValue(0.5)
    expect(within(main).getByLabelText('Dropout 滑桿')).toHaveValue('0.5')
    fireEvent.change(within(main).getByLabelText('Dropout'), { target: { value: '0.1' } })
    expect(within(main).getByLabelText('Dropout 滑桿')).toHaveValue('0.1')
    fireEvent.change(within(main).getByLabelText('訓練備註'), { target: { value: 'dropout 實驗' } })
    fireEvent.click(within(main).getByRole('button', { name: '交付後端訓練' }))
    await waitFor(() => expect(mia.api.pytorch.submitTraining).toHaveBeenCalledTimes(1))
    expect(mia.api.pytorch.submitTraining).toHaveBeenCalledWith({
      modelId: 'eegnet',
      version: '0.1.0',
      source: expect.stringContaining('class EEGNet(nn.Module):'),
      entryClass: 'EEGNet',
      notes: 'dropout 實驗',
      config: expect.objectContaining({
        datasetId: 'eegmmidb',
        version: '1.0.0',
        epochs: 3,
        dropout: 0.1
      })
    })
    const jobCard = await waitFor(() => {
      const card = sidePane.querySelector('[data-job-id="PTJOB-0001"]') as HTMLElement | null
      expect(card).not.toBeNull()
      return card as HTMLElement
    })
    expect(main.querySelector('[data-job-id="PTJOB-0001"]')).toBeNull()
    expect(within(history).getByText('1 筆 · 1 筆完成')).toBeInTheDocument()
    expect(within(jobCard).getByText('已完成')).toBeInTheDocument()
    expect(within(jobCard).getByText('驗證 balanced accuracy')).toBeInTheDocument()
    expect(within(jobCard).getByText(/source_sha256|已儲存原始碼 SHA-256/)).toBeInTheDocument()

    fireEvent.click(within(jobCard).getByRole('button', { name: '前往模型驗收' }))
    expect(usePyTorchStore.getState().mode).toBe('acceptance')
    await waitFor(() =>
      expect(within(main).getByRole('heading', { name: '模型驗收（實際 EEG 資料）' })).toBeInTheDocument()
    )
    await waitFor(() => expect(within(sidePane).getByRole('heading', { name: '模型概要' })).toBeInTheDocument())
    expect(within(sidePane).queryByRole('region', { name: '後端訓練歷史' })).not.toBeInTheDocument()
  })

  it('saves hyperparameter presets and restores them from a dialog', async () => {
    const mia = createMockMia({ pytorchWorkbenchContext: sampleWorkbenchContext() })
    await openPyTorch(mia)
    const main = screen.getByRole('main')
    fireEvent.click(within(main).getByRole('tab', { name: '後端訓練' }))
    await waitFor(() => expect(within(main).getByRole('heading', { name: '交付後端執行訓練' })).toBeInTheDocument())
    await waitFor(() => expect(mia.api.pytorch.workbenchContext).toHaveBeenCalled())
    const trainingForm = within(main).getByRole('form', { name: '後端訓練設定' })

    fireEvent.click(within(main).getByRole('button', { name: '儲存設定值' }))
    let dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByLabelText('訓練 epochs')).toHaveValue(30)

    // Saving requires a name and does not mutate the main form until saved.
    fireEvent.click(within(dialog).getByRole('button', { name: '儲存' }))
    expect(within(dialog).getByRole('alert')).toHaveTextContent('請輸入設定名稱')
    fireEvent.change(within(dialog).getByLabelText('設定名稱'), { target: { value: '快速基準' } })
    fireEvent.change(within(dialog).getByLabelText('訓練 epochs 滑桿'), { target: { value: '12' } })
    expect(within(dialog).getByLabelText('訓練 epochs')).toHaveValue(12)
    fireEvent.change(within(dialog).getByLabelText('Dropout'), { target: { value: '0.35' } })
    expect(within(trainingForm).getByLabelText('訓練 epochs')).toHaveValue(30)
    fireEvent.click(within(dialog).getByRole('button', { name: '儲存' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(usePyTorchStore.getState().trainingPresets).toHaveLength(1)
    expect(usePyTorchStore.getState().trainingPresets[0]!.name).toBe('快速基準')
    expect(loadTrainingPresets()).toMatchObject([
      { name: '快速基準', values: { epochs: 12, dropout: 0.35 } }
    ])

    fireEvent.click(within(main).getByRole('button', { name: '回復設定值' }))
    dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: '回復設定值' })).toBeInTheDocument()
    const presetButton = within(dialog).getByRole('button', { name: '快速基準' })
    const builtinButton = within(dialog).getByRole('button', { name: BUILTIN_TRAINING_PRESET_LABEL })
    expect(presetButton).toHaveAttribute('aria-pressed', 'true')
    expect(builtinButton).toHaveAttribute('aria-pressed', 'false')
    expect(within(dialog).getByLabelText('訓練 epochs')).toHaveValue(12)
    expect(within(dialog).getByLabelText('Dropout')).toHaveValue(0.35)
    expect(within(dialog).getByLabelText('Dropout 滑桿')).toHaveValue('0.35')

    // The built-in EEG 1D CNN preset loads the industry defaults.
    fireEvent.click(builtinButton)
    expect(builtinButton).toHaveAttribute('aria-pressed', 'true')
    expect(presetButton).toHaveAttribute('aria-pressed', 'false')
    expect(within(dialog).getByLabelText('訓練 epochs')).toHaveValue(30)
    expect(within(dialog).getByLabelText('Batch size')).toHaveValue(32)
    expect(within(dialog).getByLabelText('Dropout')).toHaveValue(0.5)

    fireEvent.click(presetButton)
    fireEvent.change(within(dialog).getByLabelText('訓練 epochs'), { target: { value: '20' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '套用' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(within(trainingForm).getByLabelText('訓練 epochs')).toHaveValue(20)
    expect(within(trainingForm).getByLabelText('Dropout')).toHaveValue(0.35)

    // Cancelling a restore keeps the current main values.
    fireEvent.click(within(main).getByRole('button', { name: '回復設定值' }))
    dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('訓練 epochs'), { target: { value: '30' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(within(trainingForm).getByLabelText('訓練 epochs')).toHaveValue(20)

    // Applying the built-in preset restores the default values on the main form.
    fireEvent.change(within(trainingForm).getByLabelText('訓練 epochs'), { target: { value: '40' } })
    fireEvent.change(within(trainingForm).getByLabelText('Dropout'), { target: { value: '0.15' } })
    fireEvent.click(within(main).getByRole('button', { name: '回復設定值' }))
    dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: BUILTIN_TRAINING_PRESET_LABEL }))
    fireEvent.click(within(dialog).getByRole('button', { name: '套用' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(within(trainingForm).getByLabelText('訓練 epochs')).toHaveValue(30)
    expect(within(trainingForm).getByLabelText('Batch size')).toHaveValue(32)
    expect(within(trainingForm).getByLabelText('Dropout')).toHaveValue(0.5)

    // Saved presets are persisted in local storage for the next app launch.
    expect(loadTrainingPresets().map((preset) => preset.name)).toEqual(['快速基準'])
  })

  it('guides unconfigured backends from training mode to backend settings', async () => {
    const mia = createMockMia({
      pytorchWorkbenchContext: sampleWorkbenchContext({
        backendConfigured: false,
        backendError: '尚未設定遠端後端 URL；請先到「設定 > 遠端 GPU 後端」完成連線設定。',
        datasets: [],
        jobs: [],
        evaluations: [],
        comparison: sampleComparisonReport([])
      })
    })
    await openPyTorch(mia)
    const sidePane = screen.getByRole('complementary', { name: '右側資訊面板' })
    fireEvent.click(within(screen.getByRole('main')).getByRole('tab', { name: '後端訓練' }))
    expect(await within(screen.getByRole('main')).findByText('後端執行模式需要遠端後端')).toBeInTheDocument()
    await waitFor(() =>
      expect(within(sidePane).getByRole('region', { name: '後端訓練歷史' })).toHaveTextContent('尚未設定遠端後端')
    )
    fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: '前往遠端後端設定' }))
    expect(useAppStore.getState().activeModule).toBe('settings')
    expect(useAppStore.getState().settingsCategory).toBe('backend')
  })

  it('evaluates completed models on real EEG test subjects and updates the comparison report', async () => {
    const job = sampleTrainingJob()
    const first = sampleEvaluationReport({ id: 'PTEVAL-0001', balancedAccuracy: 0.7, accuracy: 0.7 })
    const mia = createMockMia({
      pytorchWorkbenchContext: sampleWorkbenchContext({
        jobs: [job],
        evaluations: [first],
        comparison: sampleComparisonReport([first], {
          insights: ['目前最佳模型為 EEGNet：balanced accuracy 0.7000。'],
          recommendations: ['保留目前最佳設定作為基準。']
        })
      })
    })
    await openPyTorch(mia)
    const main = screen.getByRole('main')
    fireEvent.click(within(main).getByRole('tab', { name: '模型驗收' }))
    await waitFor(() =>
      expect(within(main).getByRole('heading', { name: '模型驗收（實際 EEG 資料）' })).toBeInTheDocument()
    )
    await waitFor(() => expect(mia.api.pytorch.workbenchContext).toHaveBeenCalled())
    const jobSelect = within(main).getByLabelText('選擇驗收模型') as HTMLSelectElement
    expect(jobSelect.value).toBe('PTJOB-0001')
    expect(within(main).getByLabelText('驗收資料集')).toHaveValue('eegmmidb@1.0.0')
    expect(within(main).getByText(/本次驗收 test 受試者/)).toHaveTextContent('S009、S010')

    // Parenthetical notes moved into hover tooltips on each field name.
    for (const [labelText, tooltipText] of [
      ['驗收模型', '已完成的訓練工作'],
      ['實際 EEG 資料集', '後端資料根目錄'],
      ['每檔最多 epochs', '選填'],
      ['驗收備註', '選填']
    ] as const) {
      const label = within(main).getByText(labelText)
      expect(label).toHaveClass('pytorch-has-tooltip')
      expect(label.textContent).toBe(labelText)
      fireEvent.mouseEnter(label, { clientX: 300, clientY: 200 })
      const tip = await screen.findByRole('tooltip')
      expect(tip).toHaveTextContent(tooltipText)
      expect(label).toHaveAttribute('aria-describedby', tip.id)
      expect(tip.style.left).toBe('314px')
      fireEvent.mouseMove(label, { clientX: 420, clientY: 204 })
      expect(tip.style.left).toBe('434px')
      fireEvent.mouseLeave(label)
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    }

    const history = within(main).getByRole('region', { name: '歷次模型驗收比較報表' })
    expect(within(history).getByRole('table', { name: '模型驗收歷史排名' })).toHaveTextContent('PTEVAL-0001')
    expect(within(history).getByText(/目前最佳：EEGNet/)).toBeInTheDocument()
    expect(within(history).getByText('跨模型研判：設計與設定如何影響辨識成功率')).toBeInTheDocument()
    expect(within(main).getByRole('region', { name: '模型驗收報告' })).toHaveTextContent('0.7000')

    fireEvent.change(within(main).getByLabelText('驗收每檔最多 epochs'), { target: { value: '0' } })
    fireEvent.click(within(main).getByRole('button', { name: '以實際 EEG 資料執行驗收' }))
    expect(await within(main).findByText(/每檔最多 epochs 必須是 1–512 的整數/)).toBeInTheDocument()
    expect(mia.api.pytorch.evaluateModel).not.toHaveBeenCalled()
    fireEvent.change(within(main).getByLabelText('驗收每檔最多 epochs'), { target: { value: '' } })

    fireEvent.click(within(main).getByRole('button', { name: '以實際 EEG 資料執行驗收' }))
    await waitFor(() => expect(mia.api.pytorch.evaluateModel).toHaveBeenCalledTimes(1))
    expect(mia.api.pytorch.evaluateModel).toHaveBeenCalledWith({
      jobId: 'PTJOB-0001',
      datasetId: 'eegmmidb',
      version: '1.0.0'
    })
    await waitFor(() =>
      expect(within(main).getByRole('region', { name: '模型驗收報告' })).toHaveTextContent('PTEVAL-0002')
    )
    const detail = within(main).getByRole('region', { name: '模型驗收報告' })
    expect(detail).toHaveTextContent('0.7250')
    expect(detail).toHaveTextContent('目前最佳')
    expect(detail).toHaveTextContent('新最佳結果')
    expect(detail).toHaveTextContent('混淆矩陣')
    expect(detail).toHaveTextContent('T1')
    expect(within(history).getByRole('table', { name: '模型驗收歷史排名' })).toHaveTextContent('PTEVAL-0002')
    expect(within(history).getAllByRole('button', { name: /查看驗收報告/ })).toHaveLength(2)

    fireEvent.click(within(history).getByRole('button', { name: '查看驗收報告 PTEVAL-0001' }))
    expect(within(main).getByRole('region', { name: '模型驗收報告' })).toHaveTextContent('PTEVAL-0001')
  })

  it('validates acceptance max epochs and shows an empty state when no model has completed training', async () => {
    const mia = createMockMia({ pytorchWorkbenchContext: sampleWorkbenchContext() })
    await openPyTorch(mia)
    const main = screen.getByRole('main')
    fireEvent.click(within(main).getByRole('tab', { name: '模型驗收' }))
    expect(await within(main).findByText(/尚無訓練完成的模型可驗收/)).toBeInTheDocument()
    fireEvent.click(within(main).getByRole('button', { name: '前往後端訓練' }))
    expect(usePyTorchStore.getState().mode).toBe('training')
  })
})
