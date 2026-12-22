export type PyTorchSnippetCategory = 'layer' | 'model' | 'training' | 'inference'

export interface PyTorchSnippet {
  id: string
  title: string
  summary: string
  category: PyTorchSnippetCategory
  keywords: string[]
  code: string
}

export const PYTORCH_SNIPPET_CATEGORY_LABELS: Record<PyTorchSnippetCategory, string> = {
  layer: '卷積與特徵層',
  model: '模型結構',
  training: '訓練與優化',
  inference: '推論與儲存'
}

export const PYTORCH_SNIPPETS: PyTorchSnippet[] = [
  {
    id: 'conv2d-temporal',
    title: 'nn.Conv2d 時間卷積',
    summary: '沿時間軸抽取 EEG 頻率特徵；padding 維持長度，bias=False 由後方 BatchNorm 吸收。',
    category: 'layer',
    keywords: ['conv2d', 'temporal', '時間卷積', '卷積', 'kernel', 'eeg'],
    code: 'nn.Conv2d(in_channels, out_channels, (1, kernel_length), padding=(0, kernel_length // 2), bias=False),'
  },
  {
    id: 'conv2d-depthwise',
    title: 'nn.Conv2d 深度卷積（depthwise）',
    summary: '以 (channels, 1) 卷積核跨電極混合空間資訊，groups=F1 讓每個時間濾波器獨立卷積。',
    category: 'layer',
    keywords: ['conv2d', 'depthwise', 'groups', '深度卷積', '空間卷積'],
    code: 'nn.Conv2d(F1, F1 * D, (channels, 1), groups=F1, bias=False),'
  },
  {
    id: 'batchnorm2d',
    title: 'nn.BatchNorm2d 批次正規化',
    summary: '正規化卷積特徵分布、穩定訓練；num_features 填入前一層輸出通道數。',
    category: 'layer',
    keywords: ['batchnorm', 'normalization', '正規化', 'batch'],
    code: 'nn.BatchNorm2d(num_features),'
  },
  {
    id: 'elu',
    title: 'nn.ELU 激活函數',
    summary: '平滑非線性激活，負值保留梯度，常用於 EEGNet 特徵區塊。',
    category: 'layer',
    keywords: ['elu', 'activation', '激活', '非線性'],
    code: 'nn.ELU(),'
  },
  {
    id: 'avgpool2d',
    title: 'nn.AvgPool2d 時間池化',
    summary: '沿時間軸平均池化以縮短序列；修改 pool 大小時需同步更新 classifier 輸入維度。',
    category: 'layer',
    keywords: ['avgpool', 'pool', '池化', '降採樣'],
    code: 'nn.AvgPool2d((1, 4)),'
  },
  {
    id: 'dropout',
    title: 'nn.Dropout 正則化',
    summary: '訓練時隨機丟棄特徵；推論與驗收前記得呼叫 model.eval()。',
    category: 'layer',
    keywords: ['dropout', 'regularization', '正則化'],
    code: 'nn.Dropout(p=dropout),'
  },
  {
    id: 'sequential-block',
    title: 'nn.Sequential 特徵區塊',
    summary: '封裝卷積、正規化、激活、池化與 dropout 的可命名特徵萃取區塊。',
    category: 'model',
    keywords: ['sequential', 'block', '特徵區塊', 'eegnet'],
    code: [
      'self.block = nn.Sequential(',
      '    nn.Conv2d(1, F1, (1, kernel_length), padding=(0, kernel_length // 2), bias=False),',
      '    nn.BatchNorm2d(F1),',
      '    nn.ELU(),',
      '    nn.AvgPool2d((1, 4)),',
      '    nn.Dropout(dropout),',
      ')'
    ].join('\n')
  },
  {
    id: 'classifier-head',
    title: 'nn.Linear 分類頭',
    summary: '將展平後的特徵維度映射成 n_classes 個類別 logits（CrossEntropyLoss 前不需 softmax）。',
    category: 'model',
    keywords: ['linear', 'classifier', '分類頭', 'logits'],
    code: 'self.classifier = nn.Linear(F2 * pooled_samples, n_classes)'
  },
  {
    id: 'forward-method',
    title: 'forward 前向傳播方法',
    summary: '自訂 nn.Module 的前向入口：通過特徵區塊、展平，再交給分類頭輸出 logits。',
    category: 'model',
    keywords: ['forward', 'nn.module', '前向', 'flatten'],
    code: [
      'def forward(self, x: torch.Tensor) -> torch.Tensor:',
      '    x = self.block(x)',
      '    x = x.flatten(start_dim=1)',
      '    return self.classifier(x)'
    ].join('\n')
  },
  {
    id: 'weight-init-kaiming',
    title: 'Kaiming 權重初始化',
    summary: '對卷積層使用 Kaiming 常態初始化，常用於搭配 ReLU／ELU 的卷積網路。',
    category: 'model',
    keywords: ['init', 'kaiming', '權重', '初始化', 'nn.init'],
    code: [
      'for module in self.modules():',
      '    if isinstance(module, nn.Conv2d):',
      '        nn.init.kaiming_normal_(module.weight, mode="fan_out", nonlinearity="relu")'
    ].join('\n')
  },
  {
    id: 'training-step',
    title: '訓練步驟（loss／backward／step）',
    summary: '一個 mini-batch 的標準訓練步驟：清梯度、前向、算 loss、反向傳播、更新參數。',
    category: 'training',
    keywords: ['train', 'training', 'loss', 'backward', 'optimizer', '訓練'],
    code: [
      'optimizer.zero_grad()',
      'logits = model(x)',
      'loss = criterion(logits, y)',
      'loss.backward()',
      'optimizer.step()'
    ].join('\n')
  },
  {
    id: 'eval-loop',
    title: '推論與評估（torch.no_grad）',
    summary: '關閉 dropout／切換 eval 並停用梯度追蹤，用於驗證或實際 EEG 驗收推論。',
    category: 'inference',
    keywords: ['eval', 'no_grad', 'inference', '推論', '驗收', 'argmax'],
    code: [
      'model.eval()',
      'with torch.no_grad():',
      '    logits = model(x)',
      '    predictions = logits.argmax(dim=1)'
    ].join('\n')
  },
  {
    id: 'checkpoint-save',
    title: '儲存 checkpoint（state_dict）',
    summary: '只保存模型參數 state_dict，方便後端 worker 與驗收流程安全載入。',
    category: 'inference',
    keywords: ['save', 'checkpoint', 'state_dict', '儲存'],
    code: 'torch.save(model.state_dict(), "checkpoint.pt")'
  },
  {
    id: 'checkpoint-load',
    title: '安全載入 checkpoint（weights_only）',
    summary: '以 weights_only=True 載入 state_dict，避免執行 pickle 中的任意程式碼。',
    category: 'inference',
    keywords: ['load', 'checkpoint', 'weights_only', '載入', 'state_dict'],
    code: [
      'state_dict = torch.load("checkpoint.pt", map_location="cpu", weights_only=True)',
      'model.load_state_dict(state_dict)'
    ].join('\n')
  }
]

export function filterPyTorchSnippets(query: string): PyTorchSnippet[] {
  const trimmed = query.trim().toLowerCase()
  if (trimmed === '') return PYTORCH_SNIPPETS
  const terms = trimmed.split(/\s+/).filter(Boolean)
  return PYTORCH_SNIPPETS.filter((snippet) => {
    const haystack = [
      snippet.title,
      snippet.summary,
      PYTORCH_SNIPPET_CATEGORY_LABELS[snippet.category],
      snippet.keywords.join(' '),
      snippet.code
    ]
      .join(' ')
      .toLowerCase()
    return terms.every((term) => haystack.includes(term))
  })
}

/**
 * Insert a snippet at the current selection. Multi-line snippets inherit the
 * indentation of the line where the insertion starts, and the returned cursor
 * points immediately after the inserted text.
 */
export function insertPyTorchSnippet(
  draft: string,
  selectionStart: number,
  selectionEnd: number,
  snippetCode: string
): { value: string; cursor: number } {
  const start = Math.max(0, Math.min(draft.length, Math.min(selectionStart, selectionEnd)))
  const end = Math.max(start, Math.min(draft.length, Math.max(selectionStart, selectionEnd)))
  const lineStart = draft.lastIndexOf('\n', Math.max(0, start - 1)) + 1
  const linePrefix = draft.slice(lineStart, start)
  const indentMatch = linePrefix.match(/^[ \t]*/)
  const indent = indentMatch ? indentMatch[0] : ''
  const normalized = snippetCode.replace(/\r\n?/g, '\n')
  const adjusted = normalized
    .split('\n')
    .map((line, index) => {
      if (index === 0 || line === '') return line
      return `${indent}${line}`
    })
    .join('\n')
  const value = `${draft.slice(0, start)}${adjusted}${draft.slice(end)}`
  return { value, cursor: start + adjusted.length }
}
