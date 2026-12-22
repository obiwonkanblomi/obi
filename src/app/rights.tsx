import { LegalPage } from '@/components/legal-page';
import { LEGAL } from '@/lib/legal';

export default function RightsPage() {
  return <LegalPage doc={LEGAL.rights} />;
}
