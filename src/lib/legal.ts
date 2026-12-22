/**
 * Single source of truth for Obi's legal copy.
 *
 * Both the in-app modal (settings.tsx) and the public, crawlable pages
 * (/privacy, /terms, /rights) render from this module, so the text a user
 * accepts at signup can never drift from the text a visitor can read.
 */

export type LegalDoc = {
  title: string;
  updated: string;
  summary: string;
  sections: { heading: string; body: string[] }[];
  contact: string;
};

const UPDATED = '2026-12-22';

export const LEGAL: Record<'terms' | 'privacy' | 'rights', LegalDoc> = {
  terms: {
    title: 'Terms of Service',
    updated: UPDATED,
    summary:
      'Obi (obi.lat) is an 18+ platform for adult creators. By using Obi you agree to the terms below.',
    sections: [
      {
        heading: 'Eligibility',
        body: [
          'You must be at least 18 years old to create an account or use Obi. By registering you confirm that you meet this requirement.',
          'We may suspend accounts we have reason to believe belong to minors, pending verification.',
        ],
      },
      {
        heading: 'Your content',
        body: [
          'You keep ownership of everything you publish. Obi does not claim ownership of your content.',
          'You may only post content you own or have the rights to distribute.',
          'You may not post content depicting minors, non-consensual acts, or material that is unlawful where you live.',
          'You may not use Obi to harass, threaten, defame, or unlawfully expose another person.',
        ],
      },
      {
        heading: 'Ownership declarations and fingerprints',
        body: [
          'When you publish, Obi computes a SHA-256 fingerprint of the content and may issue a timestamped ownership certificate.',
          'You declare, under penalty of perjury, that the content is yours to publish. False declarations carry legal liability.',
          'Certificates and fingerprints are permanently recorded. That record survives content removal, because it is evidence of what was registered and when.',
        ],
      },
      {
        heading: 'Enforcement and removal',
        body: [
          'We may remove content that violates these terms, and may suspend or terminate accounts for repeated violations.',
          'Removing content does not remove its fingerprint or certificate, and does not create a licence for others to reuse it.',
          'You can appeal a removal by contacting legal@obi.lat.',
        ],
      },
      {
        heading: 'Disclaimers',
        body: [
          'Obi is provided "as is". We do not warrant uninterrupted availability, and we are not liable for content posted by other users.',
          'Nothing in these terms is legal advice, and a fingerprint is not a substitute for copyright registration in your jurisdiction.',
        ],
      },
      {
        heading: 'Changes',
        body: [
          'If we make material changes to these terms we will notify registered users before they take effect.',
          'Continuing to use Obi after a change takes effect means you accept the updated terms.',
        ],
      },
    ],
    contact: 'legal@obi.lat',
  },

  privacy: {
    title: 'Privacy Policy',
    updated: UPDATED,
    summary:
      'Obi is built on a privacy-first foundation: we collect what we need to run and protect your account, and nothing more.',
    sections: [
      {
        heading: 'What we collect',
        body: [
          'Account details: username, email address, and a password stored only as a bcrypt hash. We never store your plaintext password.',
          'Content you publish, plus the SHA-256 fingerprint computed from it and any ownership certificate issued for it.',
          'Limited technical data needed for security and abuse prevention, such as sign-in timestamps and rate-limit counters.',
        ],
      },
      {
        heading: 'What we never do',
        body: [
          'We do not sell your personal data.',
          'We do not use your content to train AI models.',
          'We do not share your personal information with third parties for their own purposes.',
          'We do not show targeted advertising.',
        ],
      },
      {
        heading: 'How long we keep it',
        body: [
          'Account data is kept while your account is open. Deleting your account removes your profile and personal details.',
          'Ownership certificates and fingerprints are retained after deletion, because their purpose is to evidence prior registration. They contain no additional personal data.',
          'Security logs are kept for a limited period for abuse investigation, then discarded.',
        ],
      },
      {
        heading: 'Your rights',
        body: [
          'You can request a copy of your personal data, correct it, or ask us to delete your account.',
          'You can object to a specific processing activity, and if you are in the EEA or UK you may lodge a complaint with your local supervisory authority.',
          'Requests can be sent to privacy@obi.lat and are actioned within 30 days.',
        ],
      },
      {
        heading: 'Sharing and processors',
        body: [
          'We use a small number of infrastructure providers for hosting, storage, and delivery. They process data only on our instructions.',
          'We may disclose data if legally compelled, and will tell you when we are permitted to.',
        ],
      },
      {
        heading: 'Cookies and local storage',
        body: [
          'Obi uses local storage to keep you signed in and to remember interface preferences. We do not use third-party advertising cookies.',
        ],
      },
      {
        heading: 'Age requirement',
        body: [
          'Obi is restricted to adults. We do not knowingly collect personal data from anyone under 18, and we delete such accounts when we become aware of them.',
        ],
      },
    ],
    contact: 'privacy@obi.lat',
  },

  rights: {
    title: 'Your Rights',
    updated: UPDATED,
    summary: 'Obi is built around one principle: your content is yours.',
    sections: [
      {
        heading: 'SHA-256 fingerprinting',
        body: [
          'Every post is cryptographically fingerprinted at the moment of publication. The fingerprint is derived from the content itself and cannot be faked retroactively.',
        ],
      },
      {
        heading: 'Timestamped certificates',
        body: [
          'Ownership certificates are issued with immutable timestamps, so prior publication is provable.',
        ],
      },
      {
        heading: 'Penalty-of-perjury declaration',
        body: [
          'Your ownership declaration carries legal weight. False claims by others are legally actionable.',
        ],
      },
      {
        heading: 'DMCA protection',
        body: [
          'The Obi crawler monitors the web for unauthorised copies of protected content and can file takedown notices on your behalf.',
        ],
      },
      {
        heading: 'Portable proof',
        body: [
          'Your certificates are downloadable PDFs that exist outside Obi. You own the proof, not us.',
        ],
      },
    ],
    contact: 'legal@obi.lat',
  },
};

/** Plain-text rendering used by the in-app modal. */
export const legalText = (doc: LegalDoc): string =>
  [
    doc.summary,
    ...doc.sections.map((s) => `${s.heading}\n${s.body.join('\n')}`),
    `Updated ${doc.updated}. Questions: ${doc.contact}`,
  ].join('\n\n');

export const legalLastUpdated = UPDATED;
