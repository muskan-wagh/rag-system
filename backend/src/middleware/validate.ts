import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { ErrorCodes } from './errorCodes';
import { logger } from '@/utils/logger';
import { CANDIDATE_STATUS_VALUES } from '@/constants/candidateStatus';

type Source = 'body' | 'params' | 'query';

export function validate(schema: z.ZodSchema, source: Source = 'body') {
  return (req: Request, res: Response, next: NextFunction) => {
    const result = schema.safeParse(req[source]);
    if (!result.success) {
      const message = result.error.issues.map(i => `${i.path.length ? i.path.join('.') + ': ' : ''}${i.message}`).join('; ');
      logger.warn('Validation failed', { source, path: req.path, params: req.params, method: req.method, issues: result.error.issues });
      res.status(400).json({ success: false, code: ErrorCodes.VALIDATION_ERROR, error: message });
      return;
    }
    next();
  };
}

const nonEmptyString = z.string().min(1);

export const candidateStatusEnum = z.enum(CANDIDATE_STATUS_VALUES as [string, ...string[]]);

export const interviewTypeEnum = z.enum(['google_meet','zoom','ms_teams','phone','in_person']);

export const scheduleInterviewSchema = z.object({
  scheduledDate: z.string().min(1),
  scheduledTime: z.string().min(1),
  interviewType: interviewTypeEnum,
  interviewerName: z.string().optional().default(''),
  notes: z.string().optional().default(''),
});

export const updateInterviewSchema = z.object({
  scheduledDate: z.string().optional(),
  scheduledTime: z.string().optional(),
  interviewType: interviewTypeEnum.optional(),
  interviewerName: z.string().optional(),
  notes: z.string().optional(),
  status: z.enum(['scheduled','completed','cancelled']).optional(),
});

export const rejectCandidateSchema = z.object({
  reason: z.enum(['not_qualified','low_score','experience_mismatch','position_filled','other']),
  notes: z.string().optional().default(''),
});

export const makeOfferSchema = z.object({
  salary: z.number().positive().optional(),
  joiningDate: z.string().optional(),
  notes: z.string().optional().default(''),
});

export const jdTextSchema = z.object({
  jdText: nonEmptyString,
});

export const searchSchema = z.object({
  jdText: nonEmptyString,
  limit: z.number().int().positive().max(100).optional(),
  page: z.number().int().positive().optional(),
  filters: z.object({
    minExperience: z.number().min(0).optional(),
    maxExperience: z.number().min(0).optional(),
    skills: z.array(z.string()).optional(),
    educationLevel: z.string().optional(),
  }).optional(),
  explain: z.boolean().optional(),
});

export const compareSchema = z.object({
  jdText: nonEmptyString,
  candidateIds: z.array(z.string()).min(2),
});

export const batchSchema = z.object({
  ids: z.array(z.string()).min(1),
});

export const updateStatusSchema = z.object({
  status: candidateStatusEnum,
});

export const addNoteSchema = z.object({
  noteText: nonEmptyString,
});

export const idParamSchema = z.object({
  id: nonEmptyString,
});

export const sendGmailOutreachSchema = z.object({
  to: z.string().email('Invalid recipient email address'),
  subject: z.string().min(1, 'Subject is required').max(200),
  body: z.string().min(1, 'Email body is required').max(10000),
  html: z.string().max(50000).optional(),
  replyTo: z.string().email('Invalid Reply-To email address').optional(),
  // Event-specific idempotency key (optional). Same key + same recruiter =
  // one send; omit for each-send-is-a-new-event semantics.
  idempotencyKey: z.string().min(8).max(200).optional(),
});

const ALLOWED_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
] as const;

const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB

const uploadedFileSchema = z.object({
  fieldname: z.literal('resume'),
  originalname: z.string().min(1, 'File must have a name'),
  mimetype: z.enum(ALLOWED_MIME_TYPES, {
    error: 'Unsupported file format. Please upload a PDF or DOCX file.',
  }),
  size: z.number().max(MAX_FILE_SIZE, 'File too large. Maximum size is 5MB.'),
  buffer: z.instanceof(Buffer),
});

/**
 * Middleware: validates the uploaded file (set by multer) using Zod.
 * Must be placed AFTER upload.single('resume') in the middleware chain.
 */
export function validateUploadedFile(req: Request, res: Response, next: NextFunction): void {
  const file = req.file;
  if (!file) {
    res.status(400).json({
      success: false,
      code: ErrorCodes.VALIDATION_ERROR,
      error: 'No file uploaded. Please attach a PDF or DOCX resume.',
    });
    return;
  }

  const result = uploadedFileSchema.safeParse(file);
  if (!result.success) {
    const message = result.error.issues.map(i => i.message).join('; ');
    logger.warn('File validation failed', { path: req.path, issues: result.error.issues });
    res.status(400).json({
      success: false,
      code: ErrorCodes.VALIDATION_ERROR,
      error: message,
    });
    return;
  }

  next();
}

// === RECRUITER ASSESSMENT BUILDER (shapes only — semantic rules live in
// services/assessments/validation.ts so publish gates share one source) ===

export const questionTypeEnum = z.enum(['mcq', 'coding', 'sql', 'subjective']);

const assessmentSettingsSchema = z.object({
  randomize_questions: z.boolean().optional(),
  allow_revisit: z.boolean().optional(),
  auto_submit: z.boolean().optional(),
}).optional();

const newJobSchema = z.object({
  title: z.string().min(1, 'Job title is required').max(200),
  description: z.string().max(5000).optional().default(''),
}).optional();

const assessmentFieldsSchema = z.object({
  name: z.string().max(200).optional().default(''),
  description: z.string().max(10000).optional().default(''),
  instructions: z.string().max(20000).optional().default(''),
  duration_minutes: z.number().int().positive('Duration must be a positive number of minutes').max(1440).optional(),
  passing_score: z.number().min(0, 'Passing score must be >= 0').optional(),
  skills: z.array(z.string().max(100)).max(50).optional(),
  settings: assessmentSettingsSchema,
  available_from: z.string().max(100).optional(),
  available_until: z.string().max(100).optional(),
});

/**
 * Job lifecycle status vocabulary.
 *
 * `jobs.status` is constrained by `jobs_status_check` to exactly these two
 * values (migration 20261013). The legacy default this database carried —
 * 'draft' — violated that constraint and made every `POST /api/jobs` fail
 * with a 23514. Keeping the enum here means the API rejects a bad status with
 * a 400 and a readable message instead of a 23514 surfacing as a 500.
 *
 * NB: this is the JOB lifecycle (open | closed) and is deliberately separate
 * from the ASSESSMENT lifecycle (draft | published) — they are different
 * state machines on different tables.
 */
export const jobStatusEnum = z.enum(['open', 'closed']);

export const createJobSchema = z.object({
  title: z.string().min(1, 'Job title is required').max(200),
  description: z.string().max(5000).optional().default(''),
  upload_session_id: z.string().min(1).optional(),
  /**
   * Optional at the API surface for backwards compatibility, but when
   * supplied it MUST be in the canonical vocabulary. New jobs default to
   * 'open' server-side — the recruiter never has to pass it.
   */
  status: jobStatusEnum.optional(),
});

export const updateJobStatusSchema = z.object({
  status: jobStatusEnum,
});

export const createAssessmentSchema = assessmentFieldsSchema.extend({
  job_id: z.string().min(1).optional(),
  new_job: newJobSchema,
});

export const updateAssessmentSchema = assessmentFieldsSchema.extend({
  job_id: z.string().min(1).nullable().optional(),
  new_job: newJobSchema,
});

export const assessmentIdParamSchema = z.object({
  assessmentId: nonEmptyString,
});

export const assessmentQuestionParamSchema = z.object({
  assessmentId: nonEmptyString,
  questionId: nonEmptyString,
});

export const questionPayloadSchema = z.object({
  type: questionTypeEnum,
  title: z.string().max(500).optional().default(''),
  prompt: z.string().max(20000).optional().default(''),
  payload: z.record(z.string(), z.unknown()).optional().default({}),
  marks: z.number().optional().default(1),
  skill_tag: z.string().max(100).optional().default(''),
  is_required: z.boolean().optional().default(true),
});

export const reorderQuestionsSchema = z.object({
  orderedIds: z.array(z.string().min(1)).min(1, 'orderedIds must list every question ID').max(500),
});

export const createInvitesSchema = z.object({
  candidateIds: z.array(z.string().min(1)).min(1, 'Select at least one candidate').max(100),
});

export const eligibleQuerySchema = z.object({
  filter: z.enum(['eligible', 'all']).optional().default('eligible'),
  page: z.string().optional(),
  limit: z.string().optional(),
  search: z.string().max(200).optional(),
});

// AI generation: counts only — skills/JD always come from the server-side Job.
export const generateAssessmentSchema = z.object({
  job_id: nonEmptyString,
  question_types: z.object({
    mcq: z.number().int().min(0).max(30).optional(),
    coding: z.number().int().min(0).max(30).optional(),
    sql: z.number().int().min(0).max(30).optional(),
    subjective: z.number().int().min(0).max(30).optional(),
  }),
  difficulty: z.enum(['easy', 'medium', 'hard', 'mixed']).optional().default('mixed'),
  duration_minutes: z.number().int().positive().max(480).optional(),
  passing_score: z.number().min(0).optional(),
  marks_per_question: z.number().int().positive().max(20).optional(),
  experience_level: z.string().max(500).optional(),
  education: z.string().max(1000).optional(),
  skills: z.array(z.string().max(100)).max(30).optional(),
});

/**
 * Regeneration is a "replace this question with a fresh one" action, so an
 * empty body is legitimate — the existing question's type is the default.
 * `express.json()` leaves `req.body` undefined for a bodyless POST, so the
 * object must default rather than reject, otherwise the no-op regenerate
 * returns 400 before the handler ever runs.
 */
export const regenerateQuestionSchema = z
  .object({
    type: questionTypeEnum.optional(),
  })
  .optional()
  .default({});

// Per-job progression config: recruiter-controlled toggles only.
const progressionConfigSchema = z.object({
  screening_to_assessment: z.boolean().optional(),
  assessment_to_technical: z.boolean().optional(),
  technical_to_hr: z.boolean().optional(),
  hr_to_offer: z.boolean().optional(),
  assessment_auto_invite: z.boolean().optional(),
  interview_auto_invite: z.boolean().optional(),
  /**
   * Explicit override letting a recruiter keep sending invitations for a
   * CLOSED job. It exists in DEFAULT_PROGRESSION_CONFIG (and in the DB), so
   * it must be settable here too — otherwise `mergeProgressionConfig` silently
   * drops it and the recruiter can never enable it through the API.
   */
  allow_invites_when_closed: z.boolean().optional(),
});

export const jobConfigSchema = z.union([
  progressionConfigSchema,
  z.object({ progression_config: progressionConfigSchema }),
]);

export const jobIdParamSchema = z.object({
  jobId: nonEmptyString,
});

// === CANDIDATE ASSESSMENT (session-cookie auth; never trust body IDs) ===

export const exchangeTokenSchema = z.object({
  token: z.string().min(10, 'token is required').max(500),
});

export const candidateAttemptParamSchema = z.object({
  attemptId: nonEmptyString,
});

export const saveAnswerSchema = z.object({
  questionId: nonEmptyString,
  answer: z.unknown().optional(),
  language: z.string().max(50).optional(),
  code: z.string().max(65536).optional(),
});

export const runCodeSchema = z.object({
  questionId: nonEmptyString,
  language: z.string().min(1).max(50),
  sourceCode: z.string().min(1, 'sourceCode is required').max(65536),
  stdin: z.string().max(16384).optional().default(''),
});

export const proctoringEventSchema = z.object({
  eventType: z.enum([
    'TAB_SWITCH',
    'FULLSCREEN_EXIT',
    'COPY',
    'PASTE',
    'CAMERA_DISABLED',
    'MIC_DISABLED',
    'NETWORK_DISCONNECTED',
    'NETWORK_RECONNECTED',
  ]),
  metadata: z.record(z.string(), z.unknown()).optional().default({}),
});

export const screeningRunSchema = z.object({
  candidateIds: z.array(z.string().min(1)).max(200).optional(),
  jdText: z.string().min(1).max(20000).optional(),
});

export const screeningOverrideSchema = z.object({
  advance: z.boolean(),
  reason: z.string().max(2000).optional().default(''),
});

export const interviewEvaluationSchema = z.object({
  technicalKnowledge: z.number().int().min(1).max(5).optional(),
  problemSolving: z.number().int().min(1).max(5).optional(),
  communication: z.number().int().min(1).max(5).optional(),
  codeQuality: z.number().int().min(1).max(5).optional(),
  overallRecommendation: z.enum(['strong_hire', 'hire', 'no_hire', 'strong_no_hire', 'hold']),
  summary: z.string().max(5000).optional().default(''),
  privateNotes: z.string().max(10000).optional().default(''),
  interviewerName: z.string().max(200).optional().default(''),
});

export const scheduleStageInterviewSchema = z.object({
  interviewerName: z.string().max(200).optional().default(''),
  scheduledDate: z.string().min(1).optional(),
  scheduledTime: z.string().min(1).optional(),
  meetingLink: z.string().max(1000).optional().default(''),
});

export const rescheduleInterviewSchema = z.object({
  scheduledDate: z.string().min(1).optional(),
  scheduledTime: z.string().min(1).optional(),
  meetingLink: z.string().max(1000).optional(),
  interviewerName: z.string().max(200).optional(),
});

export const interviewStatusSchema = z.object({
  status: z.enum(['scheduled', 'joined', 'in_progress', 'completed', 'cancelled', 'no_show']),
});

export const pushCodingProblemSchema = z.object({
  problemId: nonEmptyString,
});

export const updateLiveCodeSchema = z.object({
  code: z.string().max(65536),
  version: z.number().int().min(0).optional().default(0),
});

export const runLiveCodeSchema = z.object({
  stdin: z.string().max(16384).optional().default(''),
});

export const videoEventSchema = z.object({
  type: z.enum(['camera_disabled', 'mic_disabled', 'camera_enabled', 'mic_enabled']),
});

export const generateReportSchema = z.object({
  reportType: z.enum(['internal', 'candidate']).optional().default('candidate'),
  jobId: z.string().min(1).nullable().optional(),
  sendEmail: z.boolean().optional().default(false),
});

export const sendReportSchema = z.object({
  resend: z.boolean().optional().default(false),
});

export const finalDecisionSchema = z.object({
  decision: z.enum(['Hired', 'Rejected', 'Hold']),
  jobId: z.string().min(1).nullable().optional(),
  sendEmail: z.boolean().optional().default(true),
});
