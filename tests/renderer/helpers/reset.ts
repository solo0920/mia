import { resetAppStoreForTests } from '../../../src/renderer/src/store/app-store'
import { resetBackendFormForTests } from '../../../src/renderer/src/store/backend-form-store'
import { resetDicomStoreForTests } from '../../../src/renderer/src/store/dicom-store'
import { resetEegStoreForTests } from '../../../src/renderer/src/store/eeg-store'
import { resetEngineStoreForTests } from '../../../src/renderer/src/store/engine-store'
import { resetLayoutStoreForTests } from '../../../src/renderer/src/store/layout-store'
import { resetPacsStoreForTests } from '../../../src/renderer/src/store/pacs-store'
import { resetSettingsFormForTests } from '../../../src/renderer/src/store/settings-form-store'
import { resetUpdateStoreForTests } from '../../../src/renderer/src/store/update-store'

export function resetAllStores(): void {
  resetAppStoreForTests()
  resetLayoutStoreForTests()
  resetEngineStoreForTests()
  resetSettingsFormForTests()
  resetBackendFormForTests()
  resetUpdateStoreForTests()
  resetDicomStoreForTests()
  resetPacsStoreForTests()
  resetEegStoreForTests()
}
