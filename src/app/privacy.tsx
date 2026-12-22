import { LegalPage } from '@/components/legal-page';
import { LEGAL } from '@/lib/legal';

export default function PrivacyPage() {
  return <LegalPage doc={LEGAL.privacy} />;
}
