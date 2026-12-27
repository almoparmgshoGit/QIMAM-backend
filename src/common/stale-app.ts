/** Sent with every request by the app since it could be told apart from the copy built into the store release. */
export const APP_BUNDLE_HEADER = 'x-app-bundle';

/** The iPhone builds of 1.0.1, the one on the App Store being 6. Their requests carry iOS's own «qmm/<build>» agent. */
const STALE_IPHONE_BUILD = /^qmm\/[456] /;

const MESSAGE = 'يجري الآن تنزيل تحديث مهم. يُرجى الانتظار دقيقة، ثم إغلاق التطبيق تمامًا من قائمة التطبيقات المفتوحة وفتحه من جديد.';

/**
 * Whether the request comes from the copy of the app built into the iPhone store release, or an update nearly as old.
 * That copy fetches the newest update but runs it only at its next launch, so a new student signs up on it without the
 * questions added since. Android's build applies updates at its first launch, and builds after 6 hold the questions.
 */
export const isStaleApp = (userAgent: string | undefined, bundle: string | undefined): boolean =>
  !bundle && STALE_IPHONE_BUILD.test(userAgent ?? '');

/**
 * The update settings as that copy should read them: «update the app» covers it, by the oldest allowed version it
 * already understands, while it fetches the update behind. No store link, as the store has nothing newer.
 */
export const withReopenNotice = <T extends { appUpdates: { storeUrls: { ios: string | null } } }>(config: T) => ({
  ...config,
  appUpdates: {
    ...config.appUpdates,
    ota: { enabled: true, apply: 'IMMEDIATE' as const },
    minVersion: '999.0.0',
    latestVersion: null,
    message: MESSAGE,
    storeUrls: { ...config.appUpdates.storeUrls, ios: null },
  },
});
