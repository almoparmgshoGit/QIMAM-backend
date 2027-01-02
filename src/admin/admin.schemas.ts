import { z } from 'zod';
import { ATTENDANCE_ENDS_AT_PATTERN } from '../common/attendance-window.js';
import { ageSchema, circleTimeSchema } from '../auth/auth.schemas.js';
import { PERMISSION_KEYS } from '../auth/permissions.js';
import { passwordSchema } from '../auth/staff-auth.schemas.js';
import { idSchema, pageFields, phoneField, textField } from '../common/staff-api.js';

const accountStatus = z.enum(['ACTIVE', 'SUSPENDED']);
const staffRole = z.enum(['TEACHER', 'SUPERVISOR', 'ADMIN', 'EMPLOYEE']);
const capacity = z.number().int().min(1).max(200);
/** Men teach and supervise the men's section, and women the women's. */
const section = z.enum(['WOMEN', 'MEN']);

const correctionTracks = z
  .array(idSchema)
  .max(50)
  .transform((ids) => [...new Set(ids)]);

const emailField = z
  .email()
  .max(254)
  .transform((value) => value.toLowerCase());

export const createStaffSchema = z
  .strictObject({
    fullName: textField(120),
    email: emailField.optional(),
    phone: phoneField.optional(),
    role: staffRole,
    // The column's own default, for clients that predate the men's section.
    section: section.default('WOMEN'),
    /** A teacher's supervisor. She may start without one and be assigned later. */
    supervisorId: idSchema.optional(),
    /** A free circle for a new teacher to take. */
    circleId: idSchema.optional(),
    /** An employee's rank, or one that lets a teacher or supervisor work in the administration too. */
    rankId: idSchema.optional(),
    /** A correction teacher's tracks. Any at all make her one, and open غرفة تصحيح التلاوة to her. */
    correctionTrackIds: correctionTracks.optional(),
    /** Set by the administration, who hands it to the account holder. Without it a one-time setup link is issued instead. */
    password: passwordSchema.optional(),
  })
  .refine((value) => !value.supervisorId || value.role === 'TEACHER', { message: 'only a teacher has a supervisor', path: ['supervisorId'] })
  .refine((value) => (value.rankId === undefined ? value.role !== 'EMPLOYEE' : value.role !== 'ADMIN'), {
    message: 'an employee needs a rank, and an administrator has none',
    path: ['rankId'],
  })
  .refine((value) => Boolean(value.email ?? value.phone), { message: 'an email or a phone number is required', path: ['email'] })
  .refine((value) => !value.circleId || value.role === 'TEACHER', { message: 'only a teacher takes a circle', path: ['circleId'] })
  .refine((value) => !value.correctionTrackIds?.length || value.role === 'TEACHER', {
    message: 'only a teacher corrects recitation',
    path: ['correctionTrackIds'],
  });
export type CreateStaffDto = z.infer<typeof createStaffSchema>;

/** The new password the administration sets. Without it the password is cleared and a setup link is issued. */
export const resetCredentialsSchema = z.strictObject({ password: passwordSchema.optional() }).optional();
export type ResetCredentialsDto = z.infer<typeof resetCredentialsSchema>;

export const updateStaffSchema = z
  .strictObject({
    fullName: textField(120).optional(),
    /** Null clears it, as long as the other way in remains. */
    email: emailField.nullable().optional(),
    phone: phoneField.nullable().optional(),
    /** Between teacher and supervisor only. An administrator's role is not changed here. */
    role: z.enum(['TEACHER', 'SUPERVISOR']).optional(),
    section: section.optional(),
    status: accountStatus.optional(),
    /** A staff member's rank. Only an administrator changes it. Null takes a teacher's or supervisor's away. */
    rankId: idSchema.nullable().optional(),
    /** A teacher's correction tracks, all of them. Empty makes her no longer a correction teacher. */
    correctionTrackIds: correctionTracks.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'nothing to update');
export type UpdateStaffDto = z.infer<typeof updateStaffSchema>;

const rankFields = z.strictObject({
  name: textField(80),
  description: textField(300).nullable().optional(),
  permissions: z
    .array(z.enum(PERMISSION_KEYS))
    .max(PERMISSION_KEYS.length)
    .transform((keys) => [...new Set(keys)]),
  /** Its employees act exactly as an administrator, ranks and employees included. */
  fullAccess: z.boolean(),
});
export const rankSchema = rankFields.extend({ fullAccess: z.boolean().default(false) });
export type RankDto = z.infer<typeof rankSchema>;
// Built from the fields without the default, so an edit that leaves full access out keeps it as it was.
export const updateRankSchema = rankFields.partial().refine((value) => Object.keys(value).length > 0, 'nothing to update');
export type UpdateRankDto = z.infer<typeof updateRankSchema>;

export const listStaffSchema = z.strictObject({
  ...pageFields,
  role: staffRole.optional(),
  /** The teachers assigned to this supervisor, or to none. */
  supervisorId: z.union([z.literal('none'), idSchema]).optional(),
  /** The teachers of this track: of a circle that presents it, or correcting its recitation. */
  trackId: idSchema.optional(),
  /** Teachers with a circle or a correction track ('yes'), or with neither ('no'). */
  assigned: z.enum(['yes', 'no']).optional(),
  status: accountStatus.optional(),
  section: section.optional(),
  /** Matches the name, email or phone. */
  search: z.string().trim().max(120).optional(),
});
export type ListStaffDto = z.infer<typeof listStaffSchema>;

export const listStudentsSchema = z.strictObject({
  ...pageFields,
  search: z.string().trim().max(120).optional(),
  country: z.string().trim().max(80).optional(),
  trackId: idSchema.optional(),
  /** The students in this circle now. */
  circleId: idSchema.optional(),
  section: section.optional(),
  /** The circle time she asked for at sign-up. */
  circleTime: circleTimeSchema.optional(),
  /** awaitingAssignment: accepted, and not in a circle yet. Whoever isn't accepted is under where her admission stands. */
  status: z.enum(['active', 'awaitingAssignment', 'awaitingAdmission', 'rejected', 'waitlisted', 'suspended']).optional(),
});
export type ListStudentsDto = z.infer<typeof listStudentsSchema>;

/**
 * A student the administration adds. She signs in with her phone number, or with Google or Apple on the email given
 * here: the first such sign-in with that email takes this account. `admission`: tested and accepted, or on the waitlist.
 */
export const createStudentSchema = z
  .strictObject({
    fullName: textField(120),
    phone: phoneField.nullable().optional(),
    email: emailField.nullable().optional(),
    country: textField(80),
    /** Given for a resident of Saudi Arabia. */
    region: textField(80).nullable().optional(),
    city: textField(80).nullable().optional(),
    trackId: idSchema,
    section,
    circleTime: circleTimeSchema.nullable().optional(),
    admission: z.enum(['ACCEPTED', 'WAITLISTED']).default('ACCEPTED'),
  })
  .refine((dto) => dto.phone || dto.email, { message: 'a phone number or an email', path: ['phone'] });
export type CreateStudentDto = z.infer<typeof createStudentSchema>;

/** A circle's own recitation. Never NONE: a circle without isma has hasRecitation false. */
export const circleRecitationMode = z.enum(['LIVE', 'RECORDING', 'BOTH']);

export const createCircleSchema = z.strictObject({
  name: textField(80),
  teacherId: idSchema.optional(),
  capacity: capacity.optional(),
  trackId: idSchema,
  /** حلقة إسماع. False leaves the session step out of its students' wird. */
  hasRecitation: z.boolean().optional(),
  /** The circle's own consolidation days after each surah, in place of its track's. Null follows the track. */
  consolidationDays: z.number().int().min(0).max(7).nullable().optional(),
  /** How its students recite, in place of their track's. Null follows the track. */
  recitationMode: circleRecitationMode.nullable().optional(),
  /** Until when, after midnight, the circle's day runs for automatic attendance (HH:MM, 00:00 to 05:59). */
  attendanceEndsAt: z.string().regex(ATTENDANCE_ENDS_AT_PATTERN).optional(),
});
export type CreateAdminCircleDto = z.infer<typeof createCircleSchema>;

/** A null teacher clears her. A circle always has a track, so a track can only be replaced. */
export const updateCircleSchema = z
  .strictObject({
    name: textField(80).optional(),
    teacherId: idSchema.nullable().optional(),
    capacity: capacity.optional(),
    trackId: idSchema.optional(),
    hasRecitation: z.boolean().optional(),
    consolidationDays: z.number().int().min(0).max(7).nullable().optional(),
    recitationMode: circleRecitationMode.nullable().optional(),
    attendanceEndsAt: z.string().regex(ATTENDANCE_ENDS_AT_PATTERN).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'nothing to update');
export type UpdateAdminCircleDto = z.infer<typeof updateCircleSchema>;

/** Assigns a teacher to a supervisor, or with null leaves her without one. Her circles and students go with her. */
export const moveTeacherSchema = z.strictObject({ supervisorId: idSchema.nullable() });
export type MoveTeacherDto = z.infer<typeof moveTeacherSchema>;

/** Anything the administration can correct on a student's account. A new track restarts the plan on it. */
export const updateStudentSchema = z
  .strictObject({
    status: accountStatus.optional(),
    fullName: textField(120).optional(),
    phone: phoneField.optional(),
    country: textField(80).optional(),
    /** Null clears them, as for a student outside Saudi Arabia. */
    region: textField(80).nullable().optional(),
    city: textField(80).nullable().optional(),
    section: z.enum(['WOMEN', 'MEN']).optional(),
    ageBand: ageSchema.nullable().optional(),
    circleTime: circleTimeSchema.nullable().optional(),
    trackId: idSchema.optional(),
    /** Where the stabilization track begins. Null for the other tracks. */
    trackStart: z.enum(['KAHF', 'FATIHA']).nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'nothing to update');
export type UpdateStudentDto = z.infer<typeof updateStudentSchema>;

export const moveStudentSchema = z.strictObject({ circleId: idSchema });
export type MoveStudentDto = z.infer<typeof moveStudentSchema>;

export const listTransfersSchema = z.strictObject({
  ...pageFields,
  status: z.enum(['PENDING_ADMIN', 'PENDING_TEACHER', 'COMPLETED', 'REJECTED', 'CANCELLED']).default('PENDING_ADMIN'),
});
export type ListTransfersDto = z.infer<typeof listTransfersSchema>;

export const listAuditSchema = z.strictObject({ ...pageFields, actorId: idSchema.optional() });
export type ListAuditDto = z.infer<typeof listAuditSchema>;

/** Where the student is in the plan: a surah and an ayah in it. The plan begins from the portion that holds the ayah. */
export const setPlanPositionSchema = z.strictObject({
  surah: z.number().int().min(1).max(114),
  ayah: z.number().int().min(1).max(286),
});
export type SetPlanPositionDto = z.infer<typeof setPlanPositionSchema>;

/** The day the student's plan begins, as YYYY-MM-DD in Riyadh's calendar, or null to begin it today. */
export const setPlanStartSchema = z.strictObject({
  startsOn: z.iso.date().nullable(),
});
export type SetPlanStartDto = z.infer<typeof setPlanStartSchema>;

/** A day's attendance as the administration corrects it, YYYY-MM-DD in Riyadh's calendar. A null attendance clears the day. */
export const setAttendanceSchema = z.strictObject({
  date: z.iso.date(),
  attendance: z.enum(['PRESENT', 'LATE', 'ABSENT', 'EXCUSED']).nullable(),
});
export type SetAttendanceDto = z.infer<typeof setAttendanceSchema>;
