import { describe, expect, it } from 'vitest';
import {
  filterRecipientContacts,
  eligibleContactRecipients,
  normalizeRecipientContacts,
  paginateRecipientContacts,
  pruneContactSelection,
  setContactSelection,
  setRecipientSelection
} from './recipientSelection';

const contacts = [
  { email: 'ada@example.com', name: 'Ada Lovelace' },
  { email: 'grace@example.com', name: 'Grace Hopper' },
  { email: 'invalid-address', name: 'Invalid' },
  { email: 'ada@example.com', name: 'Duplicate' },
  { email: 'opted-out@example.com', consent_status: 'unsubscribed' }
];

describe('email campaign recipient selection', () => {
  it('normalizes valid recipients and removes duplicates and unsubscribed contacts', () => {
    expect(normalizeRecipientContacts(contacts).map((contact) => contact.email)).toEqual([
      'ada@example.com',
      'grace@example.com'
    ]);
  });

  it('selects and deselects filtered results without losing selections on another page', () => {
    const eligible = normalizeRecipientContacts(contacts);
    const visible = filterRecipientContacts(eligible, 'grace');
    let selection = setRecipientSelection(new Map(), paginateRecipientContacts(eligible, 0, 1), true);
    selection = setRecipientSelection(selection, visible, true);

    expect([...selection.keys()]).toEqual(['ada@example.com', 'grace@example.com']);

    selection = setRecipientSelection(selection, visible, false);
    expect([...selection.keys()]).toEqual(['ada@example.com']);
  });

  it('paginates without mutating the recipient collection', () => {
    const eligible = normalizeRecipientContacts(contacts);
    expect(paginateRecipientContacts(eligible, 1, 1).map((contact) => contact.email)).toEqual(['grace@example.com']);
    expect(eligible).toHaveLength(2);
  });

  it('selects only valid, subscribed, non-suppressed contacts and prunes deleted or ineligible IDs', () => {
    const contactRows = [
      { ...contacts[0], id: 1, consent_status: 'subscribed' },
      { ...contacts[1], id: 2, consent_status: 'subscribed' },
      { ...contacts[2], id: 3, consent_status: 'subscribed' },
      { ...contacts[4], id: 4 }
    ];
    const suppressed = new Set(['grace@example.com']);
    expect(eligibleContactRecipients(contactRows, suppressed).map((contact) => contact.id)).toEqual([1]);
    expect(pruneContactSelection(new Set([1, 2, 3, 4, 99]), contactRows, suppressed)).toEqual(new Set([1]));
  });

  it('deselects only the visible subset while preserving hidden selected IDs', () => {
    const rows = [
      { email: 'ada@example.com', id: 1 },
      { email: 'grace@example.com', id: 2 }
    ];
    const selection = setContactSelection(new Set([1, 2]), [rows[0]], false);
    expect(selection).toEqual(new Set([2]));
    expect(setContactSelection(selection, rows, false)).toEqual(new Set());
  });
});
