import { Router } from 'express';
import {
  searchCandidatesHandler,
  compareCandidatesHandler,
  getCandidateHandler,
  batchCandidatesHandler,
  screeningQuestionsHandler,
  closingStrategyHandler,
  updateCandidateStatusHandler,
  addCandidateNoteHandler,
  getCandidateNotesHandler,
  getSimilarCandidatesHandler,
  getAllCandidatesHandler,
  scheduleInterviewHandler,
  getCandidateInterviewsHandler,
  updateInterviewHandler,
  makeOfferHandler,
  acceptOfferHandler,
  rejectCandidateHandler,
  generateEmailTemplateHandler,
  sendInterviewEmailHandler,
  generateOutreachEmailHandler,
  sendGmailOutreachHandler,
  getCandidateTimelineHandler,
  getCandidateBriefHandler,
} from '@/controllers/candidateController';
import { getHiringProgressHandler } from '@/controllers/progressController';
import {
  getInterviewStageHandler,
  scheduleStageInterviewHandler,
} from '@/controllers/interviewFlowController';
import {
  listReportsHandler,
  generateReportHandler,
  getReportHandler,
  downloadReportHandler,
  sendReportHandler,
  finalDecisionHandler,
} from '@/controllers/reportController';
import {
  validate,
  searchSchema,
  compareSchema,
  batchSchema,
  updateStatusSchema,
  addNoteSchema,
  idParamSchema,
  scheduleInterviewSchema,
  updateInterviewSchema,
  rejectCandidateSchema,
  makeOfferSchema,
  sendGmailOutreachSchema,
  scheduleStageInterviewSchema,
  generateReportSchema,
  sendReportSchema,
  finalDecisionSchema,
} from '@/middleware/validate';
import { requireOwnedCandidateMiddleware } from '@/middleware/ownership';

const router = Router();

// Ownership boundary for every `/:id` route below. The recruiter auth
// middleware only proves identity; this proves the candidate belongs to that
// recruiter. Without it, any authenticated recruiter could read PII, private
// notes, and mutate (hire/reject/email) any candidate in the system.
//
// Registered as a PARAM callback, NOT `router.use('/:id', ...)`: middleware
// mounted at `/:id` is a PREFIX match, so it also captured static collection
// routes such as POST /search (req.params.id === 'search'), ran the ownership
// lookup for a candidate with id "search", and returned 404 "Candidate not
// found" — making AI search/compare/batch unreachable whenever Qdrant was
// down (and even when it was healthy). Param callbacks fire only for routes
// that actually declare `:id`, leaving /search, /compare and /batch intact.
router.param('id', (req, res, next) => {
  requireOwnedCandidateMiddleware(req, res, next);
});

router.get('/', getAllCandidatesHandler);
router.post('/search', validate(searchSchema), searchCandidatesHandler);
router.post('/compare', validate(compareSchema), compareCandidatesHandler);
router.post('/batch', validate(batchSchema), batchCandidatesHandler);
router.get('/:id', validate(idParamSchema, 'params'), getCandidateHandler);
router.patch('/:id/status', validate(idParamSchema, 'params'), validate(updateStatusSchema), updateCandidateStatusHandler);
router.post('/:id/notes', validate(idParamSchema, 'params'), validate(addNoteSchema), addCandidateNoteHandler);
router.get('/:id/notes', validate(idParamSchema, 'params'), getCandidateNotesHandler);
router.post('/:id/screening-questions', validate(idParamSchema, 'params'), screeningQuestionsHandler);
router.post('/:id/closing-strategy', validate(idParamSchema, 'params'), closingStrategyHandler);
router.post('/:id/interviews', validate(idParamSchema, 'params'), validate(scheduleInterviewSchema), scheduleInterviewHandler);
router.get('/:id/interviews', validate(idParamSchema, 'params'), getCandidateInterviewsHandler);
router.patch('/:id/interviews/:interviewId', validate(idParamSchema, 'params'), validate(updateInterviewSchema), updateInterviewHandler);
router.post('/:id/offer', validate(idParamSchema, 'params'), validate(makeOfferSchema), makeOfferHandler);
router.post('/:id/hire', validate(idParamSchema, 'params'), acceptOfferHandler);
router.post('/:id/accept-offer', validate(idParamSchema, 'params'), acceptOfferHandler);
router.post('/:id/reject', validate(idParamSchema, 'params'), validate(rejectCandidateSchema), rejectCandidateHandler);
router.post('/:id/email-template', validate(idParamSchema, 'params'), generateEmailTemplateHandler);
router.post('/:id/send-email', validate(idParamSchema, 'params'), sendInterviewEmailHandler);
router.post('/:id/outreach-email', validate(idParamSchema, 'params'), generateOutreachEmailHandler);
router.post('/:id/send-gmail', validate(idParamSchema, 'params'), validate(sendGmailOutreachSchema), sendGmailOutreachHandler);
router.get('/:id/timeline', validate(idParamSchema, 'params'), getCandidateTimelineHandler);
router.get('/:id/similar', validate(idParamSchema, 'params'), getSimilarCandidatesHandler);
router.get('/:id/brief', validate(idParamSchema, 'params'), getCandidateBriefHandler);
// Unified hiring workflow (progression service is source of truth).
router.get('/:id/hiring-progress', validate(idParamSchema, 'params'), getHiringProgressHandler);
router.get('/:id/interview-stage', validate(idParamSchema, 'params'), getInterviewStageHandler);
router.post(
  '/:id/interview-stage/schedule',
  validate(idParamSchema, 'params'),
  validate(scheduleStageInterviewSchema),
  scheduleStageInterviewHandler,
);
// Candidate hiring reports + final decision (progressionService stays the progression truth;
// final-decision persists first, report/email fan-out is idempotent + failure-isolated).
router.get('/:id/reports', validate(idParamSchema, 'params'), listReportsHandler);
router.post(
  '/:id/reports/generate',
  validate(idParamSchema, 'params'),
  validate(generateReportSchema),
  generateReportHandler,
);
router.get('/:id/reports/:reportId', validate(idParamSchema, 'params'), getReportHandler);
router.get('/:id/reports/:reportId/download', validate(idParamSchema, 'params'), downloadReportHandler);
router.post(
  '/:id/reports/:reportId/send',
  validate(idParamSchema, 'params'),
  validate(sendReportSchema),
  sendReportHandler,
);
router.post(
  '/:id/final-decision',
  validate(idParamSchema, 'params'),
  validate(finalDecisionSchema),
  finalDecisionHandler,
);

export default router;