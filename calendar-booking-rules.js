const defaultBookingRules = Object.freeze({
  service: "Initial consultation",
  weekdays: Object.freeze([1, 2, 3, 4, 5]),
  opensAt: "10:00",
  closesAt: "12:00",
  breakStartsAt: "",
  breakEndsAt: "",
  durationMinutes: 30,
  minimumNoticeMinutes: 30
});

const toMinutes = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
const clock = value => typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
const invalid = message => Object.assign(new Error(message), { status: 400 });

function validateBookingRules(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("Enter booking settings.");
  const { service, weekdays, opensAt, closesAt, breakStartsAt, breakEndsAt,
    durationMinutes, minimumNoticeMinutes } = { ...defaultBookingRules, ...value };
  if (typeof service !== "string" || !service.trim() || service.trim().length > 80) {
    throw invalid("Enter a service name of 1 to 80 characters.");
  }
  if (!Array.isArray(weekdays) || !weekdays.length || weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6)) {
    throw invalid("Choose at least one booking day.");
  }
  if (!clock(opensAt) || !clock(closesAt) || toMinutes(opensAt) >= toMinutes(closesAt)) {
    throw invalid("Closing time must be after opening time.");
  }
  if (breakStartsAt !== "" || breakEndsAt !== "") {
    if (!clock(breakStartsAt) || !clock(breakEndsAt) || toMinutes(opensAt) >= toMinutes(breakStartsAt) ||
        toMinutes(breakStartsAt) >= toMinutes(breakEndsAt) || toMinutes(breakEndsAt) >= toMinutes(closesAt)) {
      throw invalid("Enter both break times within booking hours, with the start before the end.");
    }
  }
  const longestWindow = breakStartsAt
    ? Math.max(toMinutes(breakStartsAt) - toMinutes(opensAt), toMinutes(closesAt) - toMinutes(breakEndsAt))
    : toMinutes(closesAt) - toMinutes(opensAt);
  if (!Number.isInteger(durationMinutes) || durationMinutes < 15 || durationMinutes > 180 ||
      durationMinutes > longestWindow) throw invalid("Set a consultation duration of 15 to 180 minutes that fits the booking hours.");
  if (!Number.isInteger(minimumNoticeMinutes) || minimumNoticeMinutes < 0 || minimumNoticeMinutes > 1440) {
    throw invalid("Set minimum notice between 0 and 1440 minutes.");
  }
  return { service: service.trim(), weekdays: [...new Set(weekdays)].sort(), opensAt, closesAt, breakStartsAt,
    breakEndsAt, durationMinutes, minimumNoticeMinutes };
}

module.exports = { defaultBookingRules, validateBookingRules, toMinutes };
