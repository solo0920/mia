import { AcceptanceModule } from './AcceptanceModule'
import { OpenSpecModule } from './OpenSpecModule'
import { ReviewInboxModule } from './ReviewInboxModule'
import { useReviewWorkspaceStore } from '../store/review-workspace-store'

export function OpenSpecWorkspaceModule(): React.JSX.Element {
  const activeTab = useReviewWorkspaceStore((s) => s.activeTab)
  if (activeTab === 'spec') return <OpenSpecModule />
  if (activeTab === 'review') return <ReviewInboxModule />
  return <AcceptanceModule />
}
