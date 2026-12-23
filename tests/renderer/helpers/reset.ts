import { resetAcceptanceRecordsStoreForTests } from '../../../src/renderer/src/store/acceptance-records-store'
import { resetAcceptanceStoreForTests } from '../../../src/renderer/src/store/acceptance-store'
import { resetAccountStoreForTests } from '../../../src/renderer/src/store/account-store'
import { resetAppStoreForTests } from '../../../src/renderer/src/store/app-store'
import { resetBackendFormForTests } from '../../../src/renderer/src/store/backend-form-store'
import { resetDicomStoreForTests } from '../../../src/renderer/src/store/dicom-store'
import { resetDockerStoreForTests } from '../../../src/renderer/src/store/docker-store'
import { resetEegStoreForTests } from '../../../src/renderer/src/store/eeg-store'
import { resetEegAnalysisStoreForTests } from '../../../src/renderer/src/store/eeg-analysis-store'
import { resetEegWorkbenchStoreForTests } from '../../../src/renderer/src/store/eeg-workbench-store'
import { resetEngineStoreForTests } from '../../../src/renderer/src/store/engine-store'
import { resetDownloadsStoreForTests } from '../../../src/renderer/src/store/downloads-store'
import { resetLayoutStoreForTests } from '../../../src/renderer/src/store/layout-store'
import { resetLibraryStoreForTests } from '../../../src/renderer/src/store/library-store'
import { resetOpenSpecStoreForTests } from '../../../src/renderer/src/store/openspec-store'
import { resetPacsStoreForTests } from '../../../src/renderer/src/store/pacs-store'
import { resetPyTorchStoreForTests } from '../../../src/renderer/src/store/pytorch-store'
import { resetReviewInboxStoreForTests } from '../../../src/renderer/src/store/review-inbox-store'
import { resetReviewWorkspaceStoreForTests } from '../../../src/renderer/src/store/review-workspace-store'
import { resetSettingsFormForTests } from '../../../src/renderer/src/store/settings-form-store'
import { resetUpdateStoreForTests } from '../../../src/renderer/src/store/update-store'
import { resetStreamStoreForTests } from '../../../src/renderer/src/store/stream-store'

export function resetAllStores(): void {
  resetAcceptanceRecordsStoreForTests()
  resetAcceptanceStoreForTests()
  resetAccountStoreForTests()
  resetAppStoreForTests()
  resetLayoutStoreForTests()
  resetDownloadsStoreForTests()
  resetLibraryStoreForTests()
  resetOpenSpecStoreForTests()
  resetReviewInboxStoreForTests()
  resetReviewWorkspaceStoreForTests()
  resetEngineStoreForTests()
  resetSettingsFormForTests()
  resetBackendFormForTests()
  resetUpdateStoreForTests()
  resetDicomStoreForTests()
  resetDockerStoreForTests()
  resetPacsStoreForTests()
  resetPyTorchStoreForTests()
  resetEegStoreForTests()
  resetEegWorkbenchStoreForTests()
  resetEegAnalysisStoreForTests()
  resetStreamStoreForTests()
}
