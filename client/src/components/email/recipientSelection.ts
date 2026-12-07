export interface RecipientContact {
  email: string;
  name?: string;
  company?: string;
  consent_status?: string;
}

export type RecipientSelection = Map<string, RecipientContact>;
export type ContactRecipient = RecipientContact & { id: number };

export function normalizeRecipientEmail(value: string): string {
  return String(value || '').trim().toLowerCase();
}

export function isValidRecipientEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalizeRecipientEmail(value));
}

export function eligibleContactRecipients<T extends ContactRecipient>(
  contacts: T[],
  suppressedEmails: ReadonlySet<string>
): T[] {
  return contacts.filter((contact) => {
    const email = normalizeRecipientEmail(contact.email);
    return isValidRecipientEmail(email)
      && String(contact.consent_status || '').toLowerCase() === 'subscribed'
      && !suppressedEmails.has(email);
  });
}

export function pruneContactSelection<T extends ContactRecipient>(
  selectedIds: ReadonlySet<number>,
  contacts: T[],
  suppressedEmails: ReadonlySet<string>
): Set<number> {
  const eligibleIds = new Set(eligibleContactRecipients(contacts, suppressedEmails).map((contact) => contact.id));
  return new Set([...selectedIds].filter((id) => eligibleIds.has(id)));
}

export function setContactSelection<T extends ContactRecipient>(
  selectedIds: ReadonlySet<number>,
  contacts: T[],
  selected: boolean
): Set<number> {
  const next = new Set(selectedIds);
  for (const contact of contacts) {
    if (selected) next.add(contact.id);
    else next.delete(contact.id);
  }
  return next;
}

export function normalizeRecipientContacts<T extends RecipientContact>(contacts: T[]): T[] {
  const seen = new Set<string>();
  return contacts.filter((contact) => {
    const email = normalizeRecipientEmail(contact.email);
    if (!isValidRecipientEmail(email) || seen.has(email)) return false;
    if (['unsubscribed', 'bounced', 'suppressed'].includes(String(contact.consent_status || '').toLowerCase())) return false;
    seen.add(email);
    return true;
  });
}

export function filterRecipientContacts<T extends RecipientContact>(contacts: T[], search: string): T[] {
  const query = String(search || '').trim().toLowerCase();
  if (!query) return contacts;
  return contacts.filter((contact) =>
    `${contact.email} ${contact.name || ''} ${contact.company || ''}`.toLowerCase().includes(query)
  );
}

export function paginateRecipientContacts<T>(contacts: T[], page: number, pageSize: number): T[] {
  const safePageSize = Math.max(1, Math.floor(pageSize));
  const safePage = Math.max(0, Math.floor(page));
  return contacts.slice(safePage * safePageSize, (safePage + 1) * safePageSize);
}

export function setRecipientSelection<T extends RecipientContact>(
  selection: RecipientSelection,
  contacts: T[],
  selected: boolean
): RecipientSelection {
  const next = new Map(selection);
  for (const contact of contacts) {
    const email = normalizeRecipientEmail(contact.email);
    if (!isValidRecipientEmail(email)) continue;
    if (selected) next.set(email, { ...contact, email });
    else next.delete(email);
  }
  return next;
}
