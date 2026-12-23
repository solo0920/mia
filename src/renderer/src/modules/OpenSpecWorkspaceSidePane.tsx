import { AcceptanceSidePane } from './AcceptanceSidePane'
import { OpenSpecSidePane } from './OpenSpecSidePane'
import { ReviewInboxSidePane } from './ReviewInboxSidePane'
import { useReviewWorkspaceStore } from '../store/review-workspace-store'

export function OpenSpecWorkspaceSidePane(): React.JSX.Element {
  const activeTab = useReviewWorkspaceStore((s) => s.activeTab)
  if (activeTab === 'spec') return <OpenSpecSidePane />
  if (activeTab === 'review') return <ReviewInboxSidePane />
  return <AcceptanceSidePane />
}
