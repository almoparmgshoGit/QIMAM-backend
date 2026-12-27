/** Select both, then read them with phoneOf. */
export const PHONE_SELECT = { phone: true, contactPhone: true } as const;

/** The number staff reach a student on: the one she signs in with, or the one she typed after Google or Apple. */
export const phoneOf = (student: { phone: string | null; contactPhone: string | null }): string | null => student.phone ?? student.contactPhone;
