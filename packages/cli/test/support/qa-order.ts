import { createHash } from 'node:crypto';

// Literal order from the acceptance criteria, independent of both GitHub readers.
export const templateBody =
  'PACKAGE-MARK one\r\n- ACCEPT-MARK two  \r\n\r\n## Evidence \t\r\n\r\n- CI: EVID-MARK\r\n\r\n## Owner words  \r\n\r\nWORDS-MARK\r\n\r\n';

export const updatedEvidence = templateBody.replace(
  '- CI: EVID-MARK',
  '- CI: passed\r\n- Review: approved\r\nSize S · rounds 1\r\nObserver: checked',
);

export const orderHash = createHash('sha256')
  .update('V9.9 TITLE-MARK\n\nPACKAGE-MARK one\n- ACCEPT-MARK two\n\n## Owner words\n\nWORDS-MARK')
  .digest('hex');
