import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { z } from 'zod';

/** The program takes students from 17 to 60. */
export const MIN_AGE = 17;
export const MAX_AGE = 60;

/** The student's exact age in years, typed by hand. Arabic-Indic digits are accepted; it is stored as "17" to "60". */
export const ageSchema = z
  .union([z.string(), z.number()])
  .transform((value) => String(value).trim().replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660)))
  .refine((value) => /^\d{1,2}$/.test(value) && Number(value) >= MIN_AGE && Number(value) <= MAX_AGE, `age must be ${MIN_AGE} to ${MAX_AGE}`)
  .transform((value) => String(Number(value)));

/** The id of a circle time, from the list in the settings. */
export const circleTimeSchema = z.string().trim().min(1).max(40);

/** Accepts the international format and stores E.164, so one number can only ever be one account. */
export const phoneSchema = z
  .string()
  .trim()
  .max(24)
  .transform((value, ctx) => {
    const parsed = parsePhoneNumberFromString(value);
    if (!parsed?.isValid()) {
      ctx.addIssue({ code: 'custom', message: 'invalid phone number' });
      return z.NEVER;
    }
    return parsed.number;
  });

/** A track's code. Tracks are added by the administrator, so the database decides which ones exist. */
export const trackSchema = z.string().trim().min(1).max(40);
export const trackStartSchema = z.enum(['kahf', 'fatiha']);

const registrationFields = {
  fullName: z
    .string()
    .trim()
    .max(120)
    .refine((name) => name.split(/\s+/).length >= 3, 'full name must have three parts')
    // Letters, marks and spaces in any language: no markup and no control characters.
    .refine((name) => /^[\p{L}\p{M}\s'’-]+$/u.test(name), 'full name has invalid characters'),
  country: z.string().trim().min(1).max(80),
  /** Asked of residents of Saudi Arabia only. Older copies of the app send neither. */
  region: z.string().trim().min(1).max(80).nullable().optional(),
  city: z.string().trim().min(1).max(80).nullable().optional(),
  ageBand: ageSchema,
  /** Null is refused while any time is open, which the service checks. Older copies of the app don't send it. */
  circleTime: circleTimeSchema.nullable().optional(),
  /** The men's or the women's section. Circles never mix them, and the app's wording follows it. */
  section: z.enum(['women', 'men']),
  /**
   * The track is chosen after the admission test, by the teacher who gave it or by the student once accepted.
   * Older copies of the app still send one here, and it is taken.
   */
  trackId: trackSchema.optional(),
  trackStart: trackStartSchema.nullable().optional(),
  pledgesAccepted: z.literal(true),
};

// A starting point counts only on a track the administration set to offer it, so the service decides whether to keep it.
const registrationSchema = z.strictObject(registrationFields);
export type RegistrationDto = z.infer<typeof registrationSchema>;

// There is no phone field: the number comes from the token, which proves it was verified.
export const completeRegistrationSchema = z
  .strictObject({ registrationToken: z.string().max(1024), ...registrationFields });
export type CompleteRegistrationDto = z.infer<typeof completeRegistrationSchema>;

export const requestOtpSchema = z.strictObject({
  phone: phoneSchema,
  purpose: z.enum(['login', 'register']),
});
export type RequestOtpDto = z.infer<typeof requestOtpSchema>;

export const verifyOtpSchema = z.strictObject({
  phone: phoneSchema,
  code: z.string().regex(/^\d{4}$/),
  registration: registrationSchema.optional(),
});
export type VerifyOtpDto = z.infer<typeof verifyOtpSchema>;

const providerToken = z.string().min(20).max(4096);
/** Apple's one-time code, which the server trades for what it needs to revoke the link when the account is deleted. */
const authorizationCode = z.string().min(10).max(1024).optional();

/**
 * A Google ID token from the app or the website. An account signs in at once. With none yet, the answer carries what
 * Google gave, to fill the form, and a sign-up token for /auth/social/register. No code is sent either way.
 */
export const googleSignInSchema = z.strictObject({ idToken: providerToken });
export type GoogleSignInDto = z.infer<typeof googleSignInSchema>;

/** The same for Sign in with Apple, from the iPhone app or the website. */
export const appleSignInSchema = z.strictObject({
  idToken: providerToken,
  authorizationCode,
  /** Apple gives the name to the device only, and only the first time. It fills the form, where she may change it. */
  fullName: z.string().trim().max(120).optional(),
});
export type AppleSignInDto = z.infer<typeof appleSignInSchema>;

/** Creates the account of a Google or Apple account that had none, with the sign-up token from the step above. */
export const socialRegistrationSchema = z
  .strictObject({
    signupToken: z.string().max(2048),
    authorizationCode,
    /**
     * For staff to reach her. No code is sent, so it never becomes a way in. The forms require it after Google. Copies of
     * the app from before it leave it out, and still sign up.
     */
    phone: phoneSchema.optional(),
    ...registrationFields,
  });
export type SocialRegistrationDto = z.infer<typeof socialRegistrationSchema>;

export const refreshTokenSchema = z.strictObject({
  refreshToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export type RefreshTokenDto = z.infer<typeof refreshTokenSchema>;
