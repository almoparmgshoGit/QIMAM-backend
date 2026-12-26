/**
 * The dedupe keys of support notifications. They carry the conversation's id, so a notification, or the push that
 * announces it, can open that conversation directly.
 */
export const supportReplyKey = (ticketId: string, messageId: string) => `support-reply:${ticketId}:${messageId}`;
export const supportNewKey = (ticketId: string) => `support-new:${ticketId}`;

export const isSupportKey = (key: string | null | undefined): key is string => Boolean(key?.startsWith('support-'));

/** For those who answer support, not the person who asked. */
export const isNewSupportKey = (key: string | null | undefined): boolean => Boolean(key?.startsWith('support-new:'));

/** The conversation a support notification is about, or null for any other notification. */
export const supportTicketOf = (key: string | null | undefined): string | null => (isSupportKey(key) ? (key.split(':')[1] ?? null) : null);

/** The dedupe key of a message between a student and her circle's teacher. A tap on it opens the conversation. */
export const teacherChatKey = (chatId: string, messageId: string) => `teacher-chat:${chatId}:${messageId}`;

/** The conversation a teacher-chat notification is about, or null for any other notification. */
export const teacherChatOf = (key: string | null | undefined): string | null => (key?.startsWith('teacher-chat:') ? (key.split(':')[1] ?? null) : null);
