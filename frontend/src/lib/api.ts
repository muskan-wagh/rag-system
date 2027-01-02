import { API_BASE, CANDIDATE_STATUS } from "./constants"
import { apiFetch } from "./api-fetch"
import { readApiResponse } from "./http"
import type {
  ApiResponse,
  ParsedJD,
  Candidate,
  RankingResult,
  SearchFilters,
  BiasResult,
  SessionSummary,
  SessionStats,
  CandidateRecord,
  PaginatedCandidates,
  InterviewData,
  OfferData,
  TimelineEntry,
  DashboardData,
  CandidatesPageData,
  CompareResult,
} from "./types"

export type {
  ParsedJD,
  Candidate,
  RankingResult,
  RankingScore,
  SearchFilters,
  BiasResult,
  SessionSummary,
  SessionStats,
  CandidateRecord,
  PaginatedCandidates,
  InterviewData,
  OfferData,
  TimelineEntry,
  DashboardData,
  CandidatesPageData,
  CandidateBrief,
  CompareResult,
  ComparisonCandidate,
  ComparisonCandidateScore,
  ComparisonRecommendation,
  ComparisonSkillOverlap,
} from "./types"

export type { StatusFilter } from "./types"

async function request<T>(
  endpoint: string,
  options?: RequestInit,
  authorization?: string,
): Promise<ApiResponse<T>> {
  const url = `${API_BASE}${endpoint}`
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  }
  if (authorization) {
    headers["Authorization"] = authorization
  }
  const res = await apiFetch(url, {
    ...options,
    headers: { ...headers, ...(options?.headers as Record<string, string> || {}) },
  })
  return readApiResponse<T>(res, endpoint)
}

export function createApiClient(getToken: () => Promise<string | null>) {
  async function withAuth<T>(fn: (auth: string) => Promise<T>): Promise<T> {
    const token = await getToken()
    const authorization = token ? `Bearer ${token}` : ""
    return fn(authorization)
  }

  return {
    searchCandidates: (jdText: string, limit = 20, filters?: SearchFilters) =>
      withAuth((a) =>
        request<{
          results: RankingResult[]
          query: ParsedJD
          /** True when the vector index was unavailable and results came from keyword/skill fallback. */
          degraded?: boolean
          degradedReason?: "semantic_index_unavailable" | "semantic_search_error"
        }>(
          "/candidates/search",
          { method: "POST", body: JSON.stringify({ jdText, limit, filters }) },
          a,
        ),
      ),

    compareCandidates: (jdText: string, candidateIds: string[]) =>
      withAuth((a) =>
        request<{ comparison: CompareResult; query: ParsedJD }>(
          "/candidates/compare",
          { method: "POST", body: JSON.stringify({ jdText, candidateIds }) },
          a,
        ),
      ),

    getCandidate: (id: string) =>
      withAuth((a) => request<Candidate>(`/candidates/${id}`, { method: "GET" }, a)),

    batchCandidates: (ids: string[]) =>
      withAuth((a) =>
        request<Candidate[]>("/candidates/batch", {
          method: "POST",
          body: JSON.stringify({ ids }),
        }, a),
      ),

    updateCandidateStatus: (candidateId: string, status: string) =>
      withAuth((a) =>
        request<{ message: string }>(`/candidates/${candidateId}/status`, {
          method: "PATCH",
          body: JSON.stringify({ status }),
        }, a),
      ),

    addCandidateNote: (candidateId: string, noteText: string) =>
      withAuth((a) =>
        request<{ message: string }>(`/candidates/${candidateId}/notes`, {
          method: "POST",
          body: JSON.stringify({ noteText }),
        }, a),
      ),

    getCandidateNotes: (candidateId: string) =>
      withAuth((a) =>
        request<Array<{ id: string; note_text: string; created_at: string }>>(
          `/candidates/${candidateId}/notes`,
          { method: "GET" },
          a,
        ),
      ),

    getScreeningQuestions: (candidateId: string) =>
      withAuth((a) =>
        request<{ questions: Array<{ question: string; focus_area: string; why_this_matters: string }> }>(
          `/candidates/${candidateId}/screening-questions`,
          { method: "POST" },
          a,
        ),
      ),

    getClosingStrategy: (candidateId: string) =>
      withAuth((a) =>
        request<{ selling_points: Array<{ point: string; detail: string }>; major_objection: { objection: string; overcome_strategy: string } }>(
          `/candidates/${candidateId}/closing-strategy`,
          { method: "POST" },
          a,
        ),
      ),

    scanBias: (jdText: string) =>
      withAuth((a) =>
        request<BiasResult>("/scan-bias", {
          method: "POST",
          body: JSON.stringify({ jdText }),
        }, a),
      ),

    getSessions: () =>
      withAuth((a) => request<SessionSummary[]>("/sessions", { method: "GET" }, a)),

    getSessionStats: (sessionId: string) =>
      withAuth((a) => request<SessionStats>(`/sessions/${sessionId}/stats`, { method: "GET" }, a)),

    getAllCandidates: (params: {
      page?: number; limit?: number; search?: string; sortBy?: string;
      sortOrder?: "asc" | "desc"; sessionId?: string; status?: string;
    } = {}) =>
      withAuth((a) => {
        const searchParams = new URLSearchParams()
        if (params.page) searchParams.set("page", String(params.page))
        if (params.limit) searchParams.set("limit", String(params.limit))
        if (params.search) searchParams.set("search", params.search)
        if (params.sortBy) searchParams.set("sortBy", params.sortBy)
        if (params.sortOrder) searchParams.set("sortOrder", params.sortOrder)
        if (params.sessionId) searchParams.set("sessionId", params.sessionId)
        if (params.status) searchParams.set("status", params.status)
        const qs = searchParams.toString()
        return request<PaginatedCandidates>(`/candidates${qs ? `?${qs}` : ""}`, { method: "GET" }, a)
      }),

    getCandidateRecord: (id: string) =>
      withAuth((a) => request<CandidateRecord>(`/candidates/${id}`, { method: "GET" }, a)),

    scheduleInterview: (candidateId: string, data: {
      scheduledDate: string; scheduledTime: string; interviewType: string;
      interviewerName?: string; notes?: string;
    }) =>
      withAuth((a) =>
        request<InterviewData>(`/candidates/${candidateId}/interviews`, {
          method: "POST",
          body: JSON.stringify(data),
        }, a),
      ),

    getCandidateInterviews: (candidateId: string) =>
      withAuth((a) =>
        request<InterviewData[]>(`/candidates/${candidateId}/interviews`, { method: "GET" }, a),
      ),

    rescheduleInterview: (candidateId: string, interviewId: string, data: {
      scheduledDate?: string; scheduledTime?: string; interviewType?: string;
      interviewerName?: string; notes?: string; status?: string;
    }) =>
      withAuth((a) =>
        request<{ message: string }>(`/candidates/${candidateId}/interviews/${interviewId}`, {
          method: "PATCH",
          body: JSON.stringify(data),
        }, a),
      ),

    makeOffer: (candidateId: string, data: { salary?: number; joiningDate?: string; notes?: string }) =>
      withAuth((a) =>
        request<OfferData>(`/candidates/${candidateId}/offer`, {
          method: "POST",
          body: JSON.stringify(data),
        }, a),
      ),

    acceptOffer: (candidateId: string) =>
      withAuth((a) =>
        request<{ message: string }>(`/candidates/${candidateId}/hire`, { method: "POST" }, a),
      ),

    rejectCandidate: (candidateId: string, reason: string, notes?: string, changedBy?: string) =>
      withAuth((a) =>
        request<{ message: string }>(`/candidates/${candidateId}/reject`, {
          method: "POST",
          body: JSON.stringify({ reason, notes, changedBy }),
        }, a),
      ),

    generateEmailTemplate: (candidateId: string) =>
      withAuth((a) =>
        request<{ subject: string; body: string }>(`/candidates/${candidateId}/email-template`, { method: "POST" }, a),
      ),

    sendInterviewEmail: (candidateId: string, interviewId?: string, subject?: string, body?: string) =>
      withAuth((a) =>
        request<{ message: string; subject?: string; body?: string }>(`/candidates/${candidateId}/send-email`, {
          method: "POST",
          body: JSON.stringify({ interviewId, subject, body }),
        }, a),
      ),

    // Legacy Gmail endpoints (kept for the outreach modal — do not remove).
    getGmailStatus: () =>
      withAuth((a) =>
        request<{ connected: boolean; email: string; configured: boolean }>("/gmail/status", { method: "GET" }, a),
      ),

    getGmailAuthUrl: () =>
      withAuth((a) =>
        request<{ url: string }>("/gmail/auth-url", { method: "GET" }, a),
      ),

    disconnectGmail: () =>
      withAuth((a) =>
        request<{ message: string }>("/gmail/disconnect", { method: "POST" }, a),
      ),

    // Canonical Gmail integration endpoints (Settings UI uses these).
    getGmailIntegration: () =>
      withAuth((a) =>
        request<{
          connected: boolean;
          email?: string;
          status?: string;
          connectedAt?: string | null;
          lastUsedAt?: string | null;
          configured: boolean;
        }>("/integrations/gmail", { method: "GET" }, a),
      ),

    getGmailIntegrationAuthUrl: () =>
      withAuth((a) =>
        request<{ url: string }>("/integrations/gmail/auth-url", { method: "GET" }, a),
      ),

    disconnectGmailIntegration: () =>
      withAuth((a) =>
        request<{ message: string; connected: boolean }>("/integrations/gmail", { method: "DELETE" }, a),
      ),

    generateOutreachEmail: (candidateId: string) =>
      withAuth((a) =>
        request<{ to: string; subject: string; body: string }>(`/candidates/${candidateId}/outreach-email`, { method: "POST" }, a),
      ),

    sendGmailOutreach: (
      candidateId: string,
      data: { to: string; subject: string; body: string; html?: string; replyTo?: string; idempotencyKey?: string },
    ) =>
      withAuth((a) =>
        request<{ message: string; messageId?: string; from?: string }>(`/candidates/${candidateId}/send-gmail`, {
          method: "POST",
          body: JSON.stringify(data),
        }, a),
      ),

    getCandidateTimeline: (candidateId: string) =>
      withAuth((a) =>
        request<TimelineEntry[]>(`/candidates/${candidateId}/timeline`, { method: "GET" }, a),
      ),

    generateLink: (jdText: string) =>
      withAuth((a) =>
        request<{ sessionId: string; link: string; createdAt: string }>("/generate-link", {
          method: "POST",
          body: JSON.stringify({ jdText }),
        }, a),
      ),

    getDashboard: (page = 1, limit = 8) =>
      withAuth((a) =>
        request<DashboardData>(`/dashboard?page=${page}&limit=${limit}`, { method: "GET" }, a),
      ),

    getCandidatesPage: (params: {
      page?: number; limit?: number; search?: string; sortBy?: string;
      sortOrder?: "asc" | "desc"; sessionId?: string; status?: string;
    } = {}) =>
      withAuth((a) => {
        const searchParams = new URLSearchParams()
        if (params.page) searchParams.set("page", String(params.page))
        if (params.limit) searchParams.set("limit", String(params.limit))
        if (params.search) searchParams.set("search", params.search)
        if (params.sortBy) searchParams.set("sortBy", params.sortBy)
        if (params.sortOrder) searchParams.set("sortOrder", params.sortOrder)
        if (params.sessionId) searchParams.set("sessionId", params.sessionId)
        if (params.status) searchParams.set("status", params.status)
        const qs = searchParams.toString()
        return request<CandidatesPageData>(`/candidates-page${qs ? `?${qs}` : ""}`, { method: "GET" }, a)
      }),

    getCandidateBrief: (id: string) =>
      withAuth((a) =>
        request<import("./types").CandidateBrief>(`/candidates/${id}/brief`, { method: "GET" }, a),
      ),

    listSavedSearches: () =>
      withAuth((a) =>
        request<import("./types").SavedSearch[]>("/saved-searches", { method: "GET" }, a),
      ),

    createSavedSearch: (name: string, jdText: string, filters?: Record<string, unknown>) =>
      withAuth((a) =>
        request<import("./types").SavedSearch>("/saved-searches", {
          method: "POST",
          body: JSON.stringify({ name, jdText, filters }),
        }, a),
      ),

    updateSavedSearch: (id: string, updates: { name?: string; is_favorite?: boolean }) =>
      withAuth((a) =>
        request<import("./types").SavedSearch>(`/saved-searches/${id}`, {
          method: "PUT",
          body: JSON.stringify(updates),
        }, a),
      ),

    deleteSavedSearch: (id: string) =>
      withAuth((a) =>
        request<{ message: string }>(`/saved-searches/${id}`, { method: "DELETE" }, a),
      ),

    listTalentPools: () =>
      withAuth((a) =>
        request<import("./types").TalentPool[]>("/talent-pools", { method: "GET" }, a),
      ),

    createTalentPool: (name: string, savedSearchId?: string) =>
      withAuth((a) =>
        request<import("./types").TalentPool>("/talent-pools", {
          method: "POST",
          body: JSON.stringify({ name, savedSearchId }),
        }, a),
      ),

    getTalentPool: (id: string) =>
      withAuth((a) =>
        request<import("./types").TalentPool>(`/talent-pools/${id}`, { method: "GET" }, a),
      ),

    deleteTalentPool: (id: string) =>
      withAuth((a) =>
        request<{ message: string }>(`/talent-pools/${id}`, { method: "DELETE" }, a),
      ),

    addCandidateToPool: (poolId: string, candidateId: string, matchScore?: number) =>
      withAuth((a) =>
        request<{ message: string }>(`/talent-pools/${poolId}/candidates`, {
          method: "POST",
          body: JSON.stringify({ candidateId, matchScore }),
        }, a),
      ),

    removeCandidateFromPool: (poolId: string, candidateId: string) =>
      withAuth((a) =>
        request<{ message: string }>(`/talent-pools/${poolId}/candidates/${candidateId}`, { method: "DELETE" }, a),
      ),

    listSearchHistory: (page = 1, limit = 20) =>
      withAuth((a) =>
        request<import("./types").PaginatedSearchHistory>(
          `/search-history?page=${page}&limit=${limit}`, { method: "GET" }, a,
        ),
      ),

    getHistory: (params: { page?: number; limit?: number; actionType?: string; search?: string } = {}) =>
      withAuth((a) => {
        const sp = new URLSearchParams()
        if (params.page) sp.set("page", String(params.page))
        if (params.limit) sp.set("limit", String(params.limit))
        if (params.actionType) sp.set("actionType", params.actionType)
        if (params.search) sp.set("search", params.search)
        return request<import("./types").PaginatedHistory>(
          `/history${sp.toString() ? `?${sp.toString()}` : ""}`, { method: "GET" }, a,
        )
      }),

    markCandidateAsHired: (candidateId: string) =>
      withAuth((a) =>
        request<{ message: string }>(`/candidates/${candidateId}/status`, {
          method: "PATCH",
          body: JSON.stringify({ status: CANDIDATE_STATUS.HIRED }),
        }, a),
      ),

    // === Recruiter Assessment Builder ===
    listJobs: () =>
      withAuth((a) =>
        request<import("./types").MinimalJob[]>("/jobs", { method: "GET" }, a),
      ),

    createJob: (data: { title: string; description?: string; upload_session_id?: string }) =>
      withAuth((a) =>
        request<import("./types").MinimalJob>("/jobs", {
          method: "POST",
          body: JSON.stringify(data),
        }, a),
      ),

    listAssessments: (params: { jobId?: string; status?: string } = {}) =>
      withAuth((a) => {
        const sp = new URLSearchParams()
        if (params.jobId) sp.set("jobId", params.jobId)
        if (params.status) sp.set("status", params.status)
        const qs = sp.toString()
        return request<import("./types").Assessment[]>(`/assessments${qs ? `?${qs}` : ""}`, { method: "GET" }, a)
      }),

    createAssessment: (data: Record<string, unknown>) =>
      withAuth((a) =>
        request<import("./types").Assessment>("/assessments", {
          method: "POST",
          body: JSON.stringify(data),
        }, a),
      ),

    getAssessment: (id: string) =>
      withAuth((a) =>
        request<import("./types").AssessmentDetail>(`/assessments/${id}`, { method: "GET" }, a),
      ),

    saveAssessmentDraft: (id: string, data: Record<string, unknown>) =>
      withAuth((a) =>
        request<import("./types").Assessment>(`/assessments/${id}`, {
          method: "PATCH",
          body: JSON.stringify(data),
        }, a),
      ),

    publishAssessment: (id: string) =>
      withAuth((a) =>
        request<import("./types").Assessment>(`/assessments/${id}/publish`, { method: "POST" }, a),
      ),

    unpublishAssessment: (id: string) =>
      withAuth((a) =>
        request<import("./types").Assessment>(`/assessments/${id}/unpublish`, { method: "POST" }, a),
      ),

    deleteAssessment: (id: string) =>
      withAuth((a) =>
        request<{ message: string }>(`/assessments/${id}`, { method: "DELETE" }, a),
      ),

    addQuestion: (assessmentId: string, data: Record<string, unknown>) =>
      withAuth((a) =>
        request<import("./types").AssessmentQuestion>(`/assessments/${assessmentId}/questions`, {
          method: "POST",
          body: JSON.stringify(data),
        }, a),
      ),

    updateQuestion: (assessmentId: string, questionId: string, data: Record<string, unknown>) =>
      withAuth((a) =>
        request<import("./types").AssessmentQuestion>(`/assessments/${assessmentId}/questions/${questionId}`, {
          method: "PATCH",
          body: JSON.stringify(data),
        }, a),
      ),

    deleteQuestion: (assessmentId: string, questionId: string) =>
      withAuth((a) =>
        request<{ message: string }>(`/assessments/${assessmentId}/questions/${questionId}`, {
          method: "DELETE",
        }, a),
      ),

    duplicateQuestion: (assessmentId: string, questionId: string) =>
      withAuth((a) =>
        request<import("./types").AssessmentQuestion>(
          `/assessments/${assessmentId}/questions/${questionId}/duplicate`,
          { method: "POST" },
          a,
        ),
      ),

    reorderQuestions: (assessmentId: string, orderedIds: string[]) =>
      withAuth((a) =>
        request<import("./types").AssessmentQuestion[]>(`/assessments/${assessmentId}/questions/reorder`, {
          method: "PUT",
          body: JSON.stringify({ orderedIds }),
        }, a),
      ),

    getEligibleCandidates: (assessmentId: string, params: {
      filter?: "eligible" | "all"; page?: number; limit?: number; search?: string;
    } = {}) =>
      withAuth((a) => {
        const sp = new URLSearchParams()
        sp.set("filter", params.filter || "eligible")
        if (params.page) sp.set("page", String(params.page))
        if (params.limit) sp.set("limit", String(params.limit))
        if (params.search) sp.set("search", params.search)
        return request<{
          candidates: import("./types").EligibleCandidate[];
          total: number; page: number; limit: number; totalPages: number; filter: string;
        }>(`/assessments/${assessmentId}/eligible-candidates?${sp.toString()}`, { method: "GET" }, a)
      }),

    listInvites: (assessmentId: string) =>
      withAuth((a) =>
        request<import("./types").AssessmentInvite[]>(`/assessments/${assessmentId}/invites`, { method: "GET" }, a),
      ),

    sendInvites: (assessmentId: string, candidateIds: string[]) =>
      withAuth((a) =>
        request<import("./types").InviteResult>(`/assessments/${assessmentId}/invites`, {
          method: "POST",
          body: JSON.stringify({ candidateIds }),
        }, a),
      ),

    resendInvite: (assessmentId: string, candidateId: string) =>
      withAuth((a) =>
        request<{ message: string; sendCount: number; lastSentAt: string }>(
          `/assessments/${assessmentId}/invites/${candidateId}/resend`,
          { method: "POST" },
          a,
        ),
      ),

    revokeInvite: (assessmentId: string, candidateId: string) =>
      withAuth((a) =>
        request<{ message: string }>(
          `/assessments/${assessmentId}/invites/${candidateId}/revoke`,
          { method: "POST" },
          a,
        ),
      ),

    // === Unified hiring workflow ===
    getJobConfig: (jobId: string) =>
      withAuth((a) =>
        request<{ jobId: string; progression_config: Record<string, boolean> }>(
          `/jobs/${jobId}/config`,
          { method: "GET" },
          a,
        ),
      ),

    updateJobConfig: (jobId: string, config: Record<string, boolean>) =>
      withAuth((a) =>
        request<{ jobId: string; progression_config: Record<string, boolean> }>(
          `/jobs/${jobId}/config`,
          { method: "PATCH", body: JSON.stringify({ progression_config: config }) },
          a,
        ),
      ),

    getHiringSummary: (jobId: string) =>
      withAuth((a) =>
        request<{
          jobId: string;
          total: number;
          stages: Record<string, number>;
          stageCandidates: Record<string, string[]>;
          screening: { screened: number; passed: number; failed: number; overridden: number; passRate: number };
          assessment: { templatePublished: boolean; invited: number; started: number; completed: number; passed: number; passRate: number };
          technical: { count: number; technical: number; hr: number; evalOutcomes: Record<string, number> };
          final: { decisions: number; hired: number; rejected: number };
          dropOffs: { screeningFailed: number; assessmentNotPassed: number; rejected: number };
        }>(`/jobs/${jobId}/hiring-summary`, { method: "GET" }, a),
      ),

    /** Job pipeline from the authoritative job_applications table. */
    getJobPipeline: (jobId: string) =>
      withAuth((a) =>
        request<{
          jobId: string;
          total: number;
          counts: Record<string, number>;
          byStage: Record<string, Array<{ id: string; name: string }>>;
        }>(`/jobs/${jobId}/pipeline`, { method: "GET" }, a),
      ),

    /** Job candidates, one row per person (dedupe guaranteed by the DB). */
    getJobCandidates: (jobId: string, opts?: { stage?: string; limit?: number; offset?: number }) => {
      const q = new URLSearchParams();
      if (opts?.stage) q.set("stage", opts.stage);
      if (opts?.limit) q.set("limit", String(opts.limit));
      if (opts?.offset) q.set("offset", String(opts.offset));
      const qs = q.toString();
      return withAuth((a) =>
        request<{ jobId: string; candidates: Array<Record<string, unknown>>; total: number }>(
          `/jobs/${jobId}/candidates${qs ? `?${qs}` : ""}`,
          { method: "GET" },
          a,
        ),
      );
    },

    generateAssessment: (data: {
      job_id: string;
      question_types: { mcq?: number; coding?: number; sql?: number; subjective?: number };
      difficulty?: string;
      duration_minutes?: number;
      passing_score?: number;
      marks_per_question?: number;
    }) =>
      withAuth((a) =>
        request<{ assessmentId: string; questions: unknown[]; model: string; dropped: number }>(
          "/assessments/generate",
          { method: "POST", body: JSON.stringify(data) },
          a,
        ),
      ),

    regenerateQuestion: (assessmentId: string, questionId: string, type?: string) =>
      withAuth((a) =>
        request<import("./types").AssessmentQuestion>(
          `/assessments/${assessmentId}/questions/${questionId}/regenerate`,
          { method: "POST", body: JSON.stringify(type ? { type } : {}) },
          a,
        ),
      ),

    runScreening: (jobId: string, data?: { candidateIds?: string[]; jdText?: string }) =>
      withAuth((a) =>
        request<{ queued: boolean; deduplicated: boolean }>(`/jobs/${jobId}/screening/run`, {
          method: "POST",
          body: JSON.stringify(data || {}),
        }, a),
      ),

    getScreeningStatus: (jobId: string) =>
      withAuth((a) =>
        request<{
          queueState: string;
          screened: number;
          passed: number;
          failed: number;
          overridden: number;
          pending: number;
          totalCandidates: number;
          lastUpdated: string | null;
        }>(`/jobs/${jobId}/screening/status`, { method: "GET" }, a),
      ),

    listScreeningResults: (jobId: string) =>
      withAuth((a) =>
        request<Array<Record<string, unknown>>>(`/jobs/${jobId}/screening/results`, { method: "GET" }, a),
      ),

    getScreeningResult: (jobId: string, candidateId: string) =>
      withAuth((a) =>
        request<Record<string, unknown>>(`/jobs/${jobId}/screening/results/${candidateId}`, { method: "GET" }, a),
      ),

    overrideScreening: (jobId: string, candidateId: string, advance: boolean, reason?: string) =>
      withAuth((a) =>
        request<{ overridden: boolean }>(`/jobs/${jobId}/screening/${candidateId}/${advance ? "advance" : "reject"}`, {
          method: "POST",
          body: JSON.stringify({ advance, reason: reason || "" }),
        }, a),
      ),

    getHiringProgress: (candidateId: string, jobId?: string) =>
      withAuth((a) => {
        const qs = jobId ? `?jobId=${encodeURIComponent(jobId)}` : "";
        return request<{
          stages: Array<{ stage: string; state: string; score: number | null; status: string | null }>;
          currentStage: string | null;
          timeline: Array<Record<string, unknown>>;
        }>(`/candidates/${candidateId}/hiring-progress${qs}`, { method: "GET" }, a);
      }),

    // === Recruitment workspace (job-scoped) ===
    //
    // One call per selected job. The backend resolves ownership from the job,
    // so a recruiter who does not own the job gets a 404 rather than another
    // tenant's pipeline.

    getWorkspace: (jobId: string) =>
      withAuth((a) =>
        request<import("./types").WorkspacePayload>(`/jobs/${jobId}/workspace`, { method: "GET" }, a),
      ),

    /** Candidates shortlisted for THIS job — the assessment eligibility list. */
    listShortlisted: (jobId: string) =>
      withAuth((a) =>
        request<{ jobId: string; candidates: import("./types").WorkspaceCandidate[]; total: number }>(
          `/jobs/${jobId}/shortlisted`,
          { method: "GET" },
          a,
        ),
      ),

    /** Unified per-application journey for one candidate on one job. */
    getJourney: (jobId: string, candidateId: string) =>
      withAuth((a) =>
        request<import("./types").CandidateJourney>(`/jobs/${jobId}/applications/${candidateId}/journey`, {
          method: "GET",
        }, a),
      ),

    /** Everything the candidate-profile panel needs for one application. */
    getApplicationContext: (jobId: string, candidateId: string) =>
      withAuth((a) =>
        request<import("./types").ApplicationContext>(`/jobs/${jobId}/applications/${candidateId}/context`, {
          method: "GET",
        }, a),
      ),

    getShortlistEligibility: (jobId: string, candidateId: string) =>
      withAuth((a) =>
        request<import("./types").ShortlistEligibility>(
          `/jobs/${jobId}/applications/${candidateId}/shortlist-eligibility`,
          { method: "GET" },
          a,
        ),
      ),

    /**
     * Shortlist for one job. Idempotent server-side: a double click resolves to
     * a single event, and the response reports whether anything actually changed.
     */
    shortlist: (jobId: string, candidateId: string, note?: string) =>
      withAuth((a) =>
        request<import("./types").ShortlistResult>(
          `/jobs/${jobId}/applications/${candidateId}/shortlist`,
          { method: "POST", body: JSON.stringify({ note: note ?? "" }) },
          a,
        ),
      ),

    /** Reverse a shortlist. Audited, not erased. */
    unshortlist: (jobId: string, candidateId: string, reason?: string, toStage?: "Screening" | "Applied") =>
      withAuth((a) =>
        request<{ applicationId: string; stage: string; changed: boolean; message: string }>(
          `/jobs/${jobId}/applications/${candidateId}/shortlist`,
          { method: "DELETE", body: JSON.stringify({ reason: reason ?? "", toStage }) },
          a,
        ),
      ),

    /**
     * Explicit recruiter decision: advance, hold or reject. A passing score is
     * recorded as context only — it never chooses the destination.
     */
    decide: (
      jobId: string,
      candidateId: string,
      data: {
        decision: "Technical Round" | "Interview" | "Final Decision" | "Hold" | "Rejected";
        reason?: string;
        interviewerName?: string;
        percentage?: number;
        passed?: boolean;
        assessmentId?: string;
      },
    ) =>
      withAuth((a) =>
        request<import("./types").DecisionResult>(`/jobs/${jobId}/applications/${candidateId}/decision`, {
          method: "POST",
          body: JSON.stringify(data),
        }, a),
      ),

    getAssessmentPermission: (jobId: string, candidateId: string) =>
      withAuth((a) =>
        request<{ allowed: boolean; reason: string | null; applicationId: string | null }>(
          `/jobs/${jobId}/applications/${candidateId}/assessment-permission`,
          { method: "GET" },
          a,
        ),
      ),

    /** Open or close a job. Closing preserves every record. */
    setJobStatus: (jobId: string, status: "open" | "closed", reason?: string) =>
      withAuth((a) =>
        request<{ jobId: string; title: string; status: string; changed: boolean; message: string }>(
          `/jobs/${jobId}/status`,
          { method: "PATCH", body: JSON.stringify({ status, reason }) },
          a,
        ),
      ),

    updateJobAutomation: (jobId: string, progressionConfig: Record<string, boolean>) =>
      withAuth((a) =>
        request<{ jobId: string; progression_config: Record<string, boolean> }>(
          `/jobs/${jobId}/automation`,
          { method: "PATCH", body: JSON.stringify({ progression_config: progressionConfig }) },
          a,
        ),
      ),

    getInterviewStage: (candidateId: string) =>
      withAuth((a) =>
        request<{ interviews: unknown[]; invites: unknown[]; evaluations: unknown[] }>(
          `/candidates/${candidateId}/interview-stage`,
          { method: "GET" },
          a,
        ),
      ),

    scheduleStageInterview: (candidateId: string, data: Record<string, unknown>) =>
      withAuth((a) =>
        request<{ interviewId: string; inviteLink: string }>(
          `/candidates/${candidateId}/interview-stage/schedule`,
          { method: "POST", body: JSON.stringify(data) },
          a,
        ),
      ),

    submitInterviewEvaluation: (interviewId: string, data: Record<string, unknown>) =>
      withAuth((a) =>
        request<{ saved: boolean }>(`/interviews/${interviewId}/evaluation`, {
          method: "POST",
          body: JSON.stringify(data),
        }, a),
      ),

    rescheduleStageInterview: (interviewId: string, data: Record<string, unknown>) =>
      withAuth((a) =>
        request<{ interviewId: string; version: number; inviteLink: string }>(
          `/interviews/${interviewId}/schedule`,
          { method: "PATCH", body: JSON.stringify(data) },
          a,
        ),
      ),

    cancelInterview: (interviewId: string) =>
      withAuth((a) =>
        request<{ cancelled: boolean }>(`/interviews/${interviewId}/cancel`, { method: "POST" }, a),
      ),

    resendInterviewInvite: (interviewId: string) =>
      withAuth((a) =>
        request<{ resent: boolean; inviteLink: string }>(`/interviews/${interviewId}/resend`, { method: "POST" }, a),
      ),

    updateInterviewStatus: (interviewId: string, status: string) =>
      withAuth((a) =>
        request<{ status: string }>(`/interviews/${interviewId}/status`, {
          method: "PATCH",
          body: JSON.stringify({ status }),
        }, a),
      ),

    listInterviewProblems: () =>
      withAuth((a) => request<Array<Record<string, unknown>>>(`/interviews/problems`, { method: "GET" }, a)),

    getCodingSession: (interviewId: string) =>
      withAuth((a) =>
        request<Record<string, unknown>>(`/interviews/${interviewId}/coding-session`, { method: "GET" }, a),
      ),

    pushCodingProblem: (interviewId: string, problemId: string) =>
      withAuth((a) =>
        request<{ version: number }>(`/interviews/${interviewId}/coding-session/problem`, {
          method: "POST",
          body: JSON.stringify({ problemId }),
        }, a),
      ),

    resetCodingSession: (interviewId: string) =>
      withAuth((a) =>
        request<{ version: number }>(`/interviews/${interviewId}/coding-session/reset`, { method: "POST" }, a),
      ),

    runCodingSession: (interviewId: string) =>
      withAuth((a) =>
        request<Record<string, unknown>>(`/interviews/${interviewId}/coding-session/run`, {
          method: "POST",
          body: JSON.stringify({}),
        }, a),
      ),

    endInterview: (interviewId: string) =>
      withAuth((a) =>
        request<{ ended: boolean }>(`/interviews/${interviewId}/end`, { method: "POST" }, a),
      ),

    getLivekitToken: (interviewId: string) =>
      withAuth((a) =>
        request<{
          videoEnabled: boolean;
          token?: string;
          url?: string;
          room?: string;
          identity?: string;
          expiresIn?: number;
        }>(`/interviews/${interviewId}/livekit-token`, { method: "POST", body: JSON.stringify({}) }, a),
      ),

    listReports: (candidateId: string) =>
      withAuth((a) =>
        request<Array<Record<string, unknown>>>(`/candidates/${candidateId}/reports`, { method: "GET" }, a),
      ),

    generateReport: (candidateId: string, data: Record<string, unknown>) =>
      withAuth((a) =>
        request<{ reportId: string; version: number }>(`/candidates/${candidateId}/reports/generate`, {
          method: "POST",
          body: JSON.stringify(data),
        }, a),
      ),

    sendReport: (candidateId: string, reportId: string, resend?: boolean) =>
      withAuth((a) =>
        request<{ queued: boolean }>(`/candidates/${candidateId}/reports/${reportId}/send`, {
          method: "POST",
          body: JSON.stringify({ resend: resend === true }),
        }, a),
      ),

    finalDecision: (candidateId: string, data: Record<string, unknown>) =>
      withAuth((a) =>
        request<{ decision: string; report: Record<string, unknown> }>(`/candidates/${candidateId}/final-decision`, {
          method: "POST",
          body: JSON.stringify(data),
        }, a),
      ),

    downloadReport: async (candidateId: string, reportId: string): Promise<Blob> => {
      const token = await getToken()
      const res = await apiFetch(`${API_BASE}/candidates/${candidateId}/reports/${reportId}/download`, {
        method: "GET",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
      if (!res.ok) throw new Error("Download failed")
      return res.blob()
    },

    listProctoring: (attemptId: string) =>
      withAuth((a) =>
        request<Array<Record<string, unknown>>>(`/proctoring/attempts/${attemptId}`, { method: "GET" }, a),
      ),
  }
}
