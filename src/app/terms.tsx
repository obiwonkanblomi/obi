import { LegalPage } from '@/components/legal-page';
import { LEGAL } from '@/lib/legal';

export default function TermsPage() {
  return <LegalPage doc={LEGAL.terms} />;
}
