// Local-only fork: skill writes used to schedule a cloud sync pass. With sync
// gone the local write is the whole job, so this schedules nothing.
export function syncAfterLocalWrite(_reason: string): void {}
