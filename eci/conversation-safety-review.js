"use strict";

const { createSplitConversationOutcomeInterpreter } = require("./conversation-outcome-interpreter");

// Development-only companion to V6. A review requirement is neither a
// clinical finding nor an operational decision. Do not feed this envelope
// into the six-field lifecycle adapter or attach it to live notification code.
const SAFETY_REVIEW_VERSION = "eci-safety-review-v1";

function assessSafety(baseline, observation, complete) {
  const coverage = baseline.issues.includes("invalid_or_oversized_conversation")
    ? "unavailable" : complete === true ? "complete_history" : "partial_history";
  const result = (signal, evidence, reason, reviewRequired) => Object.freeze({
    version: SAFETY_REVIEW_VERSION, signal, evidence, coverage, reason, reviewRequired
  });
  // Only V6 can establish the original positive outcome. A literal anchor
  // verifies provenance, not clinical correctness.
  if (baseline.outcome.urgent === true && baseline.urgentStaffReview === true)
    return result("present", "grounded", "grounded_positive", true);

  // A structurally recognized positive proposal is worth human review even
  // when its quote is invalid. Never promote it into baseline.outcome.urgent.
  if (observation?.urgencySignal === "present")
    return result("present", "unverified", "positive_not_grounded", true);

  if (observation?.urgencySignal === "uncertain" && observation.urgencyEvidenceCheck === "unknown")
    return result("uncertain", "unverified", "meaning_uncertain", true);

  if (observation?.urgencySignal === "not_indicated" &&
      ["grounded", "negative_without_quote"].includes(observation.urgencyEvidenceCheck))
    return result("not_indicated", "checked", "no_signal_in_supplied_history", false);

  // Invalid input, invalid provider response and transport errors must not
  // become a negative safety finding. Review is a recommendation, not a page.
  return result("unassessed", "unavailable", "assessment_unavailable", true);
}

function createConversationSafetyReview({ classifyUrgency, classifyIntent, timeoutMs = 6000 } = {}) {
  if (typeof classifyUrgency !== "function" || typeof classifyIntent !== "function" ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000)
    throw Error("Explicit bounded safety review classifiers required");

  return async input => {
    // The observer belongs to a single invocation, not the shared factory.
    // Concurrent conversations cannot inherit another conversation's signal.
    let observation;
    const complete = input?.complete;
    const interpret = createSplitConversationOutcomeInterpreter({
      groundedIntent: true, classifyUrgency, classifyIntent, timeoutMs,
      observeReview: value => {
        observation = { urgencySignal: value.urgencySignal,
          urgencyEvidenceCheck: value.urgencyEvidenceCheck };
      }
    });
    const baseline = await interpret(input);
    // A nested result makes this an explicit new interface, not a silent
    // replacement for the existing V6 semantic result.
    return { baseline, safetyReview: assessSafety(baseline, observation, complete) };
  };
}

module.exports = { SAFETY_REVIEW_VERSION, createConversationSafetyReview };
