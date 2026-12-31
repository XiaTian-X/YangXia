// 养夏课程核心库：课程格式、节奏、时间轴、字幕、课程检查、规则引擎与跟练显示模型。
// 零运行时依赖，浏览器、Node、QuickJS 都能用。
// 注意：package.ts（含嵌入块字面量）和 node.ts（含 node:fs）严禁从这里导出，均仅从 @yangxia/course-core/node 导出。
export type * from "./types.ts";
export { courseLabel, courseTitle, isLessonProduct, lessonLabel, lessonDay, lessonDayText, recordedTitle, type LessonLabel } from "./lesson-label.ts";
export { isCalendarDate } from "./date.ts";
export { bmiCuts } from "./assess.ts";
export { PREPARATION_NOTICE, PREPARATION_NOTICE_VERSION } from "./consent.ts";
export { entryGate, legacyEntryBlock, screeningValidityDays, type EntryMatter, type EntryEvidence, type EntryGateInput, type EntryGateResult } from "./entry-gate.ts";
export { addDays, DAY_MS, dateInZone, dayNumber, daysBetween, hhmmInZone, isValidTimeZone, resolveTimeZone, YMD_RE } from "./date.ts";
export { applyFloor, breathFloor, DEFAULT_SETTINGS, LEGACY_BREATH, lockTraining, mergeSettings, normalizeSettings, SETTING_CHECKS, settingsOf } from "./settings.ts";
export { ATOMIC_TOKENS, RECORD_WORDS, TOKEN_SYLLABLES, canSpeak, estimateVoiceSeconds, numberTokens, recordUnits, voiceTokens, type RecordUnits } from "./voice.ts";
export { repBeats, holdBreathText, type Beat } from "./tempo.ts";
export { buildTimeline, itemSpec, type CueType, type Stage, type Timeline, type TimelineEvent, type TimelineOptions } from "./timeline.ts";
export { buildSrt, srtCues, srtTimecode, type SrtCue } from "./srt.ts";
export { courseClips, courseItems, motionAt, MOTIONS_FORMAT, spanAt, usableClip, type FigureFrame, type MotionClip, type MotionNote, type MotionSpan, type MotionsData } from "./figure-motion.ts";
export { barTarget, duckVoiceSeconds, duckWindows, isPrimaryCue, isSubCue, type DuckWindow } from "./motion.ts";
export { redlineHits, failedRedlineCases, type RedlineRules, type RedlineCase } from "./redlines.ts";
export { SOURCE_KEYS, sourceIssues, validateCourse } from "./validate.ts";
export { blockingGaps, channelName, CONSENT_AGES, CONSENT_BYS, CONSENT_KINDS, CONSENT_PHRASE, CONSENT_VIAS, CONSENTS_FORMAT, consentGaps, consentIssues, gapMessage, HEALTH_TEXT_VERSION, healthNoticeText, healthVersion, isConsentPhrase, MENU_PRODUCT, recordedItems, requiredConsents, RISK_TEXT_VERSION, riskNoticeText, riskVersion, safetySection, validateConsentsFile, type ConsentBy, type ConsentChannel, type ConsentContext, type ConsentGap, type ConsentGate, type ConsentKind, type ConsentNeed, type ConsentRecord, type ConsentRegion, type ConsentScope, type ConsentsFile, type ConsentVia } from "./consent.ts";
export { checkCourse, numbersBefore, type CheckContext } from "./check.ts";
export { MANIFEST_FORMAT, productCode, type Manifest, type ManifestExercise, type ManifestProduct } from "./manifest.ts";
export { checkDeclaration, checkNotes, DECLARATION, PROFILE_FORMAT, SESSION_FORMAT, isProfileCode, validateProfile, validateSession, type ValidateProfileOptions } from "./profile.ts";
export { bedtimeFor, bedtimeNote, checkProfileWithTemplates, missingScreening, notCoveredItems, screeningFor } from "./intake.ts";
export { checkProgress, directResume, pauseGapEvidence, resumeEligible, weekGapEvidence, checkProgressLog, FEELS, localDate, progressOn, retainProgressConditions, REVIEW_FORMAT, reviewDataName, reviewName, trainingDates, validateProgressShape, validateReview, validateSegments, type SegmentEntry, type SessionFile } from "./progress.ts";
export { addOnDefs, addOnsFromLog, allowedLevels, baseTempo, checkPlanCourse, conditionValue, courseIdFor, coursePartOf, sessionLessonTitle, currentSegment, dayRows, exportCourse, figureFor, habitPassWeeks, hasTraining, isStartCourse, MAX_PARTS, maxWeek, partLessonKey, PLANS_FORMAT, planDays, planType, progressRow, revertibleItems, ROUND_WEEKS, roundOf, roundWeek, RULES_FORMAT, ruleValue, stableParam, startLevel, trainingCount, type AddOnDef, type ExportInput, type ExportResult, type LadderLevel, type PlanRow, type PlanCue, type PlansData, type ProductPlan, type RulesData, type TrainingExport } from "./plan.ts";
export { playbackText, offlineReceipt, type OfflineReceipt } from "./offline.ts";
export { buildSession, PlayedSets, setsDoneFromPlayed, type Feeling, type ItemNote, type SessionInput, type Symptoms } from "./session.ts";
export { ASSESS_FORMAT, annualFrom, ageAt, assessRules, balanceHold, bmiOf, cardioDecision, cardioMode, checkAssessments, checkRecord, cycleEnd, doctorEvents, doctorNeed, entryHeight, fallRiskList, gap, KINDS, lastEndRecord, latestFallRisk, param, productInfo, REASONS, recordConclusion, segmentEnd, validateAssessFields, validateAssessment, type AssessContext, type AssessFile, type AssessRules, type DoctorEvent, type FallRiskEntry, type HabitRule, type NextRule } from "./assess.ts";
export { fallRiskConclusion, fallRiskIssues, fallRiskRules, FRAIL, GENERAL, officialLevel, SELF_ONLY, SEVERITY, SKIPPED, UNTESTED, validateFallRisk, validateOfficial, type FallRiskRules, type Level } from "./fallrisk.ts";
export { bodySheetLines, bodyStateOn, clearValid, cardioDoctor, cutCardio, cycleGoals, goalGate, goalCardioHint, goalIssues, goalParam, goalRules, GOALS, goalSheetLines, lastWeighed, mealGuidance, severeObese, validateGoalFields, validateGoalRecord, validateGoalReview, weekGoal, type Goal, type GoalRules } from "./goals.ts";
export { dayContext } from "./day-context.ts";
export { bodyChangeIssue, reviewedChanges, pauseForScreening, needsChangeAssessment, courseTimeIssues, offlineTiming } from "./assess.ts";
export { activeAddOns, addOnIssues, addOnSheetLines, validateAddFields } from "./senior.ts";
export { buildSheet, checkSheet, progressDate, sheetFile, sheetMark } from "./sheet.ts";
export { cleanText, conclusionLines, habitTargetsText, presentAssessmentForm, presentFormText, presentIssue } from "./present.ts";
export { progressForm, type ProgressForm, type ProgressMove, type ProgressRuleOption } from "./progress-form.ts";
export { advanceBlockedBy, buildReviewRecord, nextWeekEntry, nextWeekGoalRevert, partialMoveFields, reviewForm, reviewValues, type NextChoice, type ReviewForm, type ReviewSessionSummary } from "./review-form.ts";
export { assessmentForm, buildAssessmentRecord, fieldVisible, missingFields, type AssessmentForm, type FieldInput, type FormField, type FormSection, type MasteryView, type ShowIf } from "./assess-form.ts";
export { choiceGroups, firstSegmentTraining, intakeConditions, intakeForm, profileFromIntake, uncoveredChoiceGroups, type ChoiceGroup, type ChoiceOption, type DirectEntry, type IntakeAnswers, type IntakeCondition, type IntakeForm, type IntakeProduct, type IntakeProfileInput, type IntakeTemplates, type IntakeTraining } from "./forms.ts";
export { breathOf, fmtClock, liveFrame, parseStage, segTitle, stageSpan, unitsOf, type LiveBreath, type LiveFrame, type LiveSeg, type StageInfo } from "./live-view.ts";
export {
  auditProfileBundle,
  buildAssessContext,
  collectArchiveIssues,
  collectCourseIssues,
  collectDocumentIssues,
  collectProgressIssues,
  collectRecordIssues,
  DELIVERY_FORMAT,
  detectInvalidatedCourses,
  diffSessionFields,
  evaluateAssessment,
  exportProfileCourse,
  availableCourseVariants,
  generateProfileSheet,
  inspectEndSummary,
  normalizeSession,
  preExportErrors,
  entryTestBlock,
  reviewNamesOf,
  prepareSessionImport,
  sameJson,
  SYMPTOM_NAMES,
  type CourseDeliveryEnvelope,
  type ExportProfileCourseInput,
  type ExportProfileCourseResult,
  type InvalidatedCourse,
  type PrepareSessionImportOptions,
  type PrepareSessionImportResult,
  type ProfileBundle,
  type ProfileCourseItem,
  type ProfileDocItem,
  type TemplateBundle,
} from "./engine.ts";
export { masteryConclusion, masteryIssues, masteryItems, masteryLocked, masteryRules, pausedWithoutTraining, segmentsOf, trainingApplies, trainingHistory, trainingIssues, trainingRule, trainingExportFor, trainingRules, trainingText, trainingWeekOf, week1Decision, week1Passes, type Mastery, type MasteryRules, type TrainingByProduct, type TrainingOutcome, type TrainingRuleId, type TrainingRules, type Week1Decision } from "./training.ts";
export { preserveSwitchScreening, advanceSchool, nextSegmentOptions, openNextSegment, type NextOptionId, type NextSegmentOption, type NextSegmentOptions, type NextSegmentOpts, type NextSegmentStatus, type OpenNextSegmentResult } from "./next-segment.ts";
export { breathingSeconds, estimateCourseSeconds, EXPLAIN_MARGIN, explainedItems, explainSeconds, explainText, followOfPart, positionedFollow, splitUnits, trainingExtraSeconds } from "./split.ts";

export * from "./day.ts";
export * from "./day-profile.ts";
export * from "./calendar.ts";
export * from "./friday-recovery.ts";
