export const __ecma262_Modulo = (x: number, y: number): number => x - Math.floor(x / y) * y;

// 21.4.1.3 Day (t)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-day
// 1. Return 𝔽(floor(ℝ(t / msPerDay))).
export const __ecma262_Day = (t: number): number => Math.floor(t / 86400000);

// 21.4.1.4 TimeWithinDay (t)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-day
// 1. Return 𝔽(ℝ(t) modulo ℝ(msPerDay)).
export const __ecma262_TimeWithinDay = (t: number): number => __ecma262_Modulo(t, 86400000);

// 21.4.1.5 DaysInYear (y)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-daysinyear
export const __ecma262_DaysInYear = (y: number): number => {
  // 1. Let ry be ℝ(y).
  // 2. If (ry modulo 400) = 0, return 366𝔽.
  if (__ecma262_Modulo(y, 400) == 0) return 366;

  // 3. If (ry modulo 100) = 0, return 365𝔽.
  if (__ecma262_Modulo(y, 100) == 0) return 365;

  // 4. If (ry modulo 4) = 0, return 366𝔽.
  if (__ecma262_Modulo(y, 4) == 0) return 366;

  // 5. Return 365𝔽.
  return 365;
};

// 21.4.1.6 DayFromYear (y)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-dayfromyear
export const __ecma262_DayFromYear = (y: number): number => {
  // 1. Let ry be ℝ(y).
  // 2. NOTE: In the following steps, numYears1, numYears4, numYears100, and numYears400
  //    represent the number of years divisible by 1, 4, 100, and 400, respectively,
  //    that occur between the epoch and the start of year y.
  //    The number is negative if y is before the epoch.
  // 3. Let numYears1 be (ry - 1970).
  // 4. Let numYears4 be floor((ry - 1969) / 4).
  // 5. Let numYears100 be floor((ry - 1901) / 100).
  // 6. Let numYears400 be floor((ry - 1601) / 400).
  // 7. Return 𝔽(365 × numYears1 + numYears4 - numYears100 + numYears400).
  return 365 * (y - 1970)
    + Math.floor((y - 1969) / 4)
    - Math.floor((y - 1901) / 100)
    + Math.floor((y - 1601) / 400);
};

// 21.4.1.7 TimeFromYear (y)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-timefromyear
// 1. Return msPerDay × DayFromYear(y).
export const __ecma262_TimeFromYear = (y: number): number => 86400000 * __ecma262_DayFromYear(y);

// 21.4.1.8 YearFromTime (t)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-yearfromtime
export const __ecma262_YearFromTime = (t: number): number => {
  // 1. Return the largest integral Number y (closest to +∞) such that TimeFromYear(y) ≤ t.
  // guess year with floor(t / (365.2425 * msPerDay)) + 1970
  const y: number = Math.floor(t / 31556952000) + 1970;

  // get timestamp for guessed year
  const t2: number = __ecma262_TimeFromYear(y);

  // if timestamp is higher, we guessed too high
  if (t2 > t) return y - 1;

  // if timestamp + days in year is lower, we guessed too low
  if ((t2 + __ecma262_DaysInYear(y) * 86400000) <= t) return y + 1;

  // we guessed correct
  return y;
};

// 21.4.1.9 DayWithinYear (t)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-daywithinyear
// 1. Return Day(t) - DayFromYear(YearFromTime(t)).
export const  __ecma262_DayWithinYear = (t: number): number => __ecma262_Day(t) - __ecma262_DayFromYear(__ecma262_YearFromTime(t));

// 21.4.1.10 InLeapYear (t)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-inleapyear
// 1. If DaysInYear(YearFromTime(t)) is 366𝔽, return 1𝔽; else return +0𝔽.
export const __ecma262_InLeapYear = (t: number): number => __ecma262_DaysInYear(__ecma262_YearFromTime(t)) == 366 ? 1 : 0;

// 21.4.1.11 MonthFromTime (t)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-monthfromtime
export const __ecma262_MonthFromTime = (t: number): number => __ecma262_MonthOfDay(__ecma262_DayWithinYear(t), __ecma262_InLeapYear(t));

// steps 3 on, for callers that have both already
export const __ecma262_MonthOfDay = (dayWithinYear: number, inLeapYear: number): number => {

  // 3. If dayWithinYear < 31𝔽, return +0𝔽.
  if (dayWithinYear < 31) return 0;
  // 4. If dayWithinYear < 59𝔽 + inLeapYear, return 1𝔽.
  if (dayWithinYear < 59 + inLeapYear) return 1;
  // 5. If dayWithinYear < 90𝔽 + inLeapYear, return 2𝔽.
  if (dayWithinYear < 90 + inLeapYear) return 2;
  // 6. If dayWithinYear < 120𝔽 + inLeapYear, return 3𝔽.
  if (dayWithinYear < 120 + inLeapYear) return 3;
  // 7. If dayWithinYear < 151𝔽 + inLeapYear, return 4𝔽.
  if (dayWithinYear < 151 + inLeapYear) return 4;
  // 8. If dayWithinYear < 181𝔽 + inLeapYear, return 5𝔽.
  if (dayWithinYear < 181 + inLeapYear) return 5;
  // 9. If dayWithinYear < 212𝔽 + inLeapYear, return 6𝔽.
  if (dayWithinYear < 212 + inLeapYear) return 6;
  // 10. If dayWithinYear < 243𝔽 + inLeapYear, return 7𝔽.
  if (dayWithinYear < 243 + inLeapYear) return 7;
  // 11. If dayWithinYear < 273𝔽 + inLeapYear, return 8𝔽.
  if (dayWithinYear < 273 + inLeapYear) return 8;
  // 12. If dayWithinYear < 304𝔽 + inLeapYear, return 9𝔽.
  if (dayWithinYear < 304 + inLeapYear) return 9;
  // 13. If dayWithinYear < 334𝔽 + inLeapYear, return 10𝔽.
  if (dayWithinYear < 334 + inLeapYear) return 10;

  // 14. Assert: dayWithinYear < 365𝔽 + inLeapYear.
  // 15. Return 11𝔽.
  return 11;
};

// 21.4.1.12 DateFromTime (t)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-datefromtime
export const __ecma262_DateFromTime = (t: number): number => {
  const inLeapYear: number = __ecma262_InLeapYear(t);
  const dayWithinYear: number = __ecma262_DayWithinYear(t);
  return __ecma262_DateOfDay(dayWithinYear, inLeapYear, __ecma262_MonthOfDay(dayWithinYear, inLeapYear));
};

// steps 4 on, for callers that have all three already
export const __ecma262_DateOfDay = (dayWithinYear: number, inLeapYear: number, month: number): number => {

  // 4. If month is +0𝔽, return dayWithinYear + 1𝔽.
  if (month == 0) return dayWithinYear + 1;
  // 5. If month is 1𝔽, return dayWithinYear - 30𝔽.
  if (month == 1) return dayWithinYear - 30;
  // 6. If month is 2𝔽, return dayWithinYear - 58𝔽 - inLeapYear.
  if (month == 2) return dayWithinYear - 58 - inLeapYear;
  // 7. If month is 3𝔽, return dayWithinYear - 89𝔽 - inLeapYear.
  if (month == 3) return dayWithinYear - 89 - inLeapYear;
  // 8. If month is 4𝔽, return dayWithinYear - 119𝔽 - inLeapYear.
  if (month == 4) return dayWithinYear - 119 - inLeapYear;
  // 9. If month is 5𝔽, return dayWithinYear - 150𝔽 - inLeapYear.
  if (month == 5) return dayWithinYear - 150 - inLeapYear;
  // 10. If month is 6𝔽, return dayWithinYear - 180𝔽 - inLeapYear.
  if (month == 6) return dayWithinYear - 180 - inLeapYear;
  // 11. If month is 7𝔽, return dayWithinYear - 211𝔽 - inLeapYear.
  if (month == 7) return dayWithinYear - 211 - inLeapYear;
  // 12. If month is 8𝔽, return dayWithinYear - 242𝔽 - inLeapYear.
  if (month == 8) return dayWithinYear - 242 - inLeapYear;
  // 13. If month is 9𝔽, return dayWithinYear - 272𝔽 - inLeapYear.
  if (month == 9) return dayWithinYear - 272 - inLeapYear;
  // 14. If month is 10𝔽, return dayWithinYear - 303𝔽 - inLeapYear.
  if (month == 10) return dayWithinYear - 303 - inLeapYear;

  // 15. Assert: month is 11𝔽.
  // 16. Return dayWithinYear - 333𝔽 - inLeapYear.
  return dayWithinYear - 333 - inLeapYear;
};

// 21.4.1.13 WeekDay (t)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-weekday
// 1. Return 𝔽(ℝ(Day(t) + 4𝔽) modulo 7).
export const __ecma262_WeekDay = (t: number): number => __ecma262_Modulo(__ecma262_Day(t) + 4, 7);

// 21.4.1.14 HourFromTime (t)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-hourfromtime
// 1. Return 𝔽(floor(ℝ(t / msPerHour)) modulo HoursPerDay).
export const __ecma262_HourFromTime = (t: number): number => __ecma262_Modulo(Math.floor(t / 3600000), 24);

// 21.4.1.15 MinFromTime (t)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-minfromtime
// 1. Return 𝔽(floor(ℝ(t / msPerMinute)) modulo MinutesPerHour).
export const __ecma262_MinFromTime = (t: number): number => __ecma262_Modulo(Math.floor(t / 60000), 60);

// 21.4.1.16 SecFromTime (t)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-secfromtime
// 1. Return 𝔽(floor(ℝ(t / msPerSecond)) modulo SecondsPerMinute).
export const __ecma262_SecFromTime = (t: number): number => __ecma262_Modulo(Math.floor(t / 1000), 60);

// 21.4.1.17 msFromTime (t)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-msfromtime
// 1. Return 𝔽(ℝ(t) modulo ℝ(msPerSecond)).
export const __ecma262_msFromTime = (t: number): number => __ecma262_Modulo(t, 1000);

// Date's time zone string at utc t: +0100 (CET)
export const __Porffor_date_tzString = (t: number): bytestring => {
  const tv: number = t;
  let out: bytestring = '';
  Porffor.c`{ char buf[48]; ${out} = porf_bstr_of(buf, (u32)porf_local_tz_string(${tv}, buf)); }`;
  return out;
};

// the local time zone's id, or '' when unknown
export const __Porffor_date_zoneId = (): bytestring => {
  let out: bytestring = '';
  Porffor.c`{ char buf[256]; ${out} = porf_bstr_of(buf, (u32)porf_local_zone_id(buf, 256)); }`;
  return out;
};

// 21.4.1.25 LocalTime (t)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-localtime
// the local time zone's offset at utc t (see porf_local_offset)
export const __ecma262_LocalTime = (t: number): number => {
  let out: number = t;
  Porffor.c`${out} += porf_local_offset(${out}, 1);`;
  return out;
};

// 21.4.1.26 UTC (t)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-utc-t
export const __ecma262_UTC = (t: number): number => {
  // 1. If t is not finite, return NaN.
  if (!Number.isFinite(t)) return NaN;
  // the offset at local time t (see porf_local_offset)
  let out: number = t;
  Porffor.c`${out} -= porf_local_offset(${out}, 0);`;
  return out;
};

// 21.4.1.27 MakeTime (hour, min, sec, ms)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-maketime
export const __ecma262_MakeTime = (hour: number, min: number, sec: number, ms: number): number => {
  const h: f64 = hour;
  const m: f64 = min;
  const s: f64 = sec;
  const milli: f64 = ms;
  let whole: i32 = 0;
  Porffor.c`${whole} = fabs(${h}) < 1e9 && fabs(${m}) < 1e9 && fabs(${s}) < 1e9 && fabs(${milli}) < 1e9 && (f64)(i32)${h} == ${h} && (f64)(i32)${m} == ${m} && (f64)(i32)${s} == ${s} && (f64)(i32)${milli} == ${milli};`;
  if (whole) return ((h * 3600000 + m * 60000) + s * 1000) + milli;

  // 1. If hour is not finite, min is not finite, sec is not finite, or ms is not finite, return NaN.
  if (Porffor.fastOr(!Number.isFinite(hour), !Number.isFinite(min), !Number.isFinite(sec), !Number.isFinite(ms))) return NaN;

  // 2. Let h be 𝔽(! ToIntegerOrInfinity(hour)).
  // 3. Let m be 𝔽(! ToIntegerOrInfinity(min)).
  // 4. Let s be 𝔽(! ToIntegerOrInfinity(sec)).
  // 5. Let milli be 𝔽(! ToIntegerOrInfinity(ms)).
  // 6. Return ((h × msPerHour + m × msPerMinute) + s × msPerSecond) + milli.
  return ((ecma262.ToIntegerOrInfinity(hour) * 3600000
    + ecma262.ToIntegerOrInfinity(min) * 60000)
    + ecma262.ToIntegerOrInfinity(sec) * 1000)
    + ecma262.ToIntegerOrInfinity(ms);
};

// 21.4.1.28 MakeDay (year, month, date)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-makeday
export const __ecma262_MakeDay = (year: number, month: number, date: number): number => {
  // https://howardhinnant.github.io/date_algorithms.html#days_from_civil
  const yr: f64 = year;
  const mo: f64 = month;
  const da: f64 = date;
  let whole: f64 = NaN;
  Porffor.c`if (fabs(${yr}) < 1e6 && fabs(${mo}) < 1e6 && fabs(${da}) < 1e9 && (f64)(i32)${yr} == ${yr} && (f64)(i32)${mo} == ${mo} && (f64)(i32)${da} == ${da}) {
    const i32 m = (i32)${mo}, over = (m >= 0 ? m : m - 11) / 12, mn = m - over * 12, y = (i32)${yr} + over - (mn <= 1);
    const i32 era = (y >= 0 ? y : y - 399) / 400, yoe = y - era * 400, doy = (153 * (mn > 1 ? mn - 2 : mn + 10) + 2) / 5;
    ${whole} = (f64)((i64)era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468) + ${da} - 1.0;
  }`;
  if (whole == whole) return whole;

  // 1. If year is not finite, month is not finite, or date is not finite, return NaN.
  if (Porffor.fastOr(!Number.isFinite(year), !Number.isFinite(month), !Number.isFinite(date))) return NaN;

  // 2. Let y be 𝔽(! ToIntegerOrInfinity(year)).
  const y: number = ecma262.ToIntegerOrInfinity(year);
  // 3. Let m be 𝔽(! ToIntegerOrInfinity(month)).
  const m: number = ecma262.ToIntegerOrInfinity(month);
  // 4. Let dt be 𝔽(! ToIntegerOrInfinity(date)).
  const dt: number = ecma262.ToIntegerOrInfinity(date);

  // 5. Let ym be y + 𝔽(floor(ℝ(m) / 12)).
  let ym: number = y + Math.floor(m / 12);

  // 6. If ym is not finite, return NaN.
  if (!Number.isFinite(ym)) return NaN;

  // 7. Let mn be 𝔽(ℝ(m) modulo 12).
  const mn: number = __ecma262_Modulo(m, 12);

  // 8. Find a finite time value t such that YearFromTime(t) is ym, MonthFromTime(t) is mn, and DateFromTime(t) is 1𝔽;
  //    but if this is not possible (because some argument is out of range), return NaN.
  // https://howardhinnant.github.io/date_algorithms.html#days_from_civil
  if (mn <= 1) ym -= 1;

  const era: number = Math.trunc((ym >= 0 ? ym : (ym - 399)) / 400);
  const yoe: number = ym - era * 400;
  const doy: number = Math.trunc((153 * (mn + (mn > 1 ? -2 : 10)) + 2) / 5);
  const doe: number = yoe * 365 + Math.trunc(yoe / 4) - Math.trunc(yoe / 100) + doy;
  const day: number = era * 146097 + doe - 719468;

  // 9. Return Day(t) + dt - 1𝔽.
  // day = Day(t) (our day calculated is already as day)
  return day + dt - 1;
};

// 21.4.1.29 MakeDate (day, time)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-makedate
export const __ecma262_MakeDate = (day: number, time: number): number => {
  // 1. If day is not finite or time is not finite, return NaN.
  if (Porffor.fastOr(!Number.isFinite(day), !Number.isFinite(time))) return NaN;

  // 2. Let tv be day × msPerDay + time.
  const tv: number = day * 86400000 + time;

  // 3. If tv is not finite, return NaN.
  if (!Number.isFinite(tv)) return NaN;

  // 4. Return tv.
  return tv;
};

// 21.4.1.30 MakeFullYear (year)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-makefullyear
export const __ecma262_MakeFullYear = (year: number): number => {
  // 1. If year is NaN, return NaN.
  if (Number.isNaN(year)) return NaN;

  // 2. Let truncated be ! ToIntegerOrInfinity(year).
  const truncated: number = ecma262.ToIntegerOrInfinity(year);

  // 3. If truncated is in the inclusive interval from 0 to 99, return 1900𝔽 + 𝔽(truncated).
  if (Porffor.fastAnd(truncated >= 0, truncated <= 99)) return 1900 + truncated;

  // 4. Return 𝔽(truncated).
  return truncated;
};


// 21.4.1.31 TimeClip (time)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-timeclip
export const __ecma262_TimeClip = (time: number): number => {
  // 1. If time is not finite, return NaN.
  if (!Number.isFinite(time)) return NaN;
  // 2. If abs(ℝ(time)) > 8.64 × 10**15, return NaN.
  if (Math.abs(time) > 8.64e+15) return NaN;

  // 3. Return 𝔽(! ToIntegerOrInfinity(time)).
  return ecma262.ToIntegerOrInfinity(time);
};


// 21.4.3.1 Date.now ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.now
// This function returns the time value designating the UTC date and time of the occurrence of the call to it.
export const __Date_now = (): i64 => {
  let ms: number = 0;
  Porffor.c`struct timespec now;
clock_gettime(CLOCK_REALTIME, &now);
${ms} = (f64)now.tv_sec * 1000.0 + (f64)(now.tv_nsec / 1000000);`;
  return ms;
};

// 21.4.3.4 Date.UTC (year [, month [, date [, hours [, minutes [, seconds [, ms ]]]]]])
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.utc
export const __Date_UTC = (year: unknown, month: unknown, date: unknown, hours: unknown, minutes: unknown, seconds: unknown, ms: unknown): i64 | NaN => {
  // todo: passing undefined to params should not act like no arg was passed

  if (Porffor.fastAnd(Porffor.type(year) == Porffor.TYPES.number, (Porffor.type(month) | Porffor.type(date) | Porffor.type(hours) | Porffor.type(minutes) | Porffor.type(seconds) | Porffor.type(ms)) <= Porffor.TYPES.number)) {
    const yr: f64 = year, mo: f64 = month, da: f64 = date, hr: f64 = hours, mi: f64 = minutes, se: f64 = seconds, mil: f64 = ms;
    const one: i32 = Porffor.type(date) == Porffor.TYPES.undefined ? 1 : 0;
    let at: f64 = NaN;
    Porffor.c`{
      const f64 dd = ${one} ? 1.0 : ${da};
      if (${yr} >= 100 && ${yr} < 1e5 && fabs(${mo}) < 1e5 && fabs(dd) < 1e6 && fabs(${hr}) < 1e6 && fabs(${mi}) < 1e6 && fabs(${se}) < 1e6 && fabs(${mil}) < 1e9) {
        const i32 yi = (i32)${yr}, m = (i32)${mo}, d = (i32)dd, h = (i32)${hr}, n = (i32)${mi}, s = (i32)${se}, l = (i32)${mil};
        const i32 over = (m >= 0 ? m : m - 11) / 12, mn = m - over * 12, y = yi + over - (mn <= 1);
        const i32 era = (y >= 0 ? y : y - 399) / 400, yoe = y - era * 400, doy = (153 * (mn > 1 ? mn - 2 : mn + 10) + 2) / 5;
        ${at} = (f64)(((i64)era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468 + d - 1) * 86400000 + (i64)h * 3600000 + (i64)n * 60000 + (i64)s * 1000 + l);
      }
    }`;
    if (at == at) return at;
  }

  // 1. Let y be ? ToNumber(year).
  const y: number = ecma262.ToNumber(year);

  // 2. If month is present, let m be ? ToNumber(month); else let m be +0𝔽.
  let m: number = 0;
  if (Porffor.type(month) != Porffor.TYPES.undefined) m = ecma262.ToNumber(month);

  // 3. If date is present, let dt be ? ToNumber(date); else let dt be 1𝔽.
  let dt: number = 1;
  if (Porffor.type(date) != Porffor.TYPES.undefined) dt = ecma262.ToNumber(date);

  // 4. If hours is present, let h be ? ToNumber(hours); else let h be +0𝔽.
  let h: number = 0;
  if (Porffor.type(hours) != Porffor.TYPES.undefined) h = ecma262.ToNumber(hours);

  // 5. If minutes is present, let min be ? ToNumber(minutes); else let min be +0𝔽.
  let min: number = 0;
  if (Porffor.type(minutes) != Porffor.TYPES.undefined) min = ecma262.ToNumber(minutes);

  // 6. If seconds is present, let s be ? ToNumber(seconds); else let s be +0𝔽.
  let s: number = 0;
  if (Porffor.type(seconds) != Porffor.TYPES.undefined) s = ecma262.ToNumber(seconds);

  // 7. If ms is present, let milli be ? ToNumber(ms); else let milli be +0𝔽.
  let milli: number = 0;
  if (Porffor.type(ms) != Porffor.TYPES.undefined) milli = ecma262.ToNumber(ms);

  // 8. Let yr be MakeFullYear(y).
  // 9. Return TimeClip(MakeDate(MakeDay(yr, m, dt), MakeTime(h, min, s, milli))).
  return __ecma262_TimeClip(__ecma262_MakeDate(
    __ecma262_MakeDay(__ecma262_MakeFullYear(y), m, dt),
    __ecma262_MakeTime(h, min, s, milli)
  ));
};


export const __ecma262_WeekDayName = (tv: number): bytestring => {
  // Name of the entry in Table 62 with the Number WeekDay(tv).
  // Table 62: Names of days of the week
  const lut: bytestring = 'SunMonTueWedThuFriSat';
  const weekday: number = __ecma262_WeekDay(tv);

  const out: bytestring = Porffor.malloc(8);
  out.length = 3;

  let outPtr: number = Porffor.IR.ptr(out);
  let lutPtr: number = Porffor.IR.ptr(lut) + (weekday * 3);

  Porffor.IR.storeU8(outPtr++, 4, Porffor.IR.loadU8(lutPtr++, 4));
  Porffor.IR.storeU8(outPtr++, 4, Porffor.IR.loadU8(lutPtr++, 4));
  Porffor.IR.storeU8(outPtr, 4, Porffor.IR.loadU8(lutPtr, 4));
  return out;
};

export const __ecma262_MonthName = (tv: number): bytestring => {
  // Name of the entry in Table 63 with the Number MonthFromTime(tv).
  // Table 63: Names of months of the year
  const lut: bytestring = 'JanFebMarAprMayJunJulAugSepOctNovDec';
  const month: number = __ecma262_MonthFromTime(tv);

  const out: bytestring = Porffor.malloc(8);
  out.length = 3;

  let outPtr: number = Porffor.IR.ptr(out);
  let lutPtr: number = Porffor.IR.ptr(lut) + (month * 3);

  Porffor.IR.storeU8(outPtr++, 4, Porffor.IR.loadU8(lutPtr++, 4));
  Porffor.IR.storeU8(outPtr++, 4, Porffor.IR.loadU8(lutPtr++, 4));
  Porffor.IR.storeU8(outPtr, 4, Porffor.IR.loadU8(lutPtr, 4));
  return out;
};

// fixed width decimal at ptr, NaN if out of bounds or not digits
export const __Porffor_date_digits = (ptr: i32, count: i32, endPtr: i32): number => {
  if (ptr + count > endPtr) return NaN;

  let n: number = 0;
  for (let i: i32 = 0; i < count; i++) {
    const chr: i32 = Porffor.IR.loadU8(ptr + i, 4);
    if (Porffor.fastOr(chr < 48, chr > 57)) return NaN;
    n = n * 10 + (chr - 48);
  }

  return n;
};

// DTSF parser
export const __ecma262_ParseDTSF = (string: bytestring): number => {
  // YYYY[-MM[-DD]][THH:mm[:ss[.sss]][Z|+HH:mm|-HH:mm]], expanded years are +YYYYYY or -YYYYYY
  let ptr: i32 = Porffor.IR.ptr(string);
  const endPtr: i32 = ptr + string.length;

  let y: number;
  let chr: i32 = Porffor.IR.loadU8(ptr, 4);
  if (Porffor.fastOr(chr == 43, chr == 45)) { // + -
    y = __Porffor_date_digits(ptr + 1, 6, endPtr);
    if (chr == 45) {
      if (y == 0) return NaN;
      y = -y;
    }
    ptr += 7;
  } else {
    y = __Porffor_date_digits(ptr, 4, endPtr);
    ptr += 4;
  }

  let m: number = 0;
  let dt: number = 1;
  // YYYY/MM/DD is a common local time variant
  const sep: i32 = ptr < endPtr ? Porffor.IR.loadU8(ptr, 4) : 0;
  let local: boolean = sep == 47;
  if (Porffor.fastOr(sep == 45, sep == 47)) { // - /
    m = __Porffor_date_digits(ptr + 1, 2, endPtr) - 1;
    ptr += 3;
    if (Porffor.fastAnd(ptr < endPtr, Porffor.IR.loadU8(ptr, 4) == sep)) {
      dt = __Porffor_date_digits(ptr + 1, 2, endPtr);
      ptr += 3;
    }
  }

  let h: number = 0;
  let min: number = 0;
  let s: number = 0;
  let milli: number = 0;
  chr = ptr + 1 < endPtr ? Porffor.IR.loadU8(ptr, 4) : 0;
  if (Porffor.fastOr(chr == 84, chr == 116, Porffor.fastAnd(chr == 32, Porffor.IR.loadU8(ptr + 1, 4) >= 48, Porffor.IR.loadU8(ptr + 1, 4) <= 57))) { // T t or a space before digits
    // date-time forms without an offset are local time
    local = true;
    h = __Porffor_date_digits(ptr + 1, 2, endPtr);
    if (Porffor.IR.loadU8(ptr + 3, 4) != 58) return NaN; // :
    min = __Porffor_date_digits(ptr + 4, 2, endPtr);
    ptr += 6;

    if (Porffor.fastAnd(ptr < endPtr, Porffor.IR.loadU8(ptr, 4) == 58)) { // :
      s = __Porffor_date_digits(ptr + 1, 2, endPtr);
      ptr += 3;

      if (Porffor.fastAnd(ptr < endPtr, Porffor.IR.loadU8(ptr, 4) == 46)) { // .
        // any number of fraction digits, only milliseconds count
        ptr++;
        let scale: number = 100;
        const start: i32 = ptr;
        while (ptr < endPtr) {
          const d: i32 = Porffor.IR.loadU8(ptr, 4) - 48;
          if (Porffor.fastOr(d < 0, d > 9)) break;
          milli += d * scale;
          scale /= 10;
          ptr++;
        }
        if (ptr == start) return NaN;
        milli = Math.floor(milli);
      }
    }

    if (Porffor.fastOr(h > 24, min > 59, s > 59, Porffor.fastAnd(h == 24, min + s + milli > 0))) return NaN;

    chr = Porffor.IR.loadU8(ptr, 4);
    if (Porffor.fastAnd(ptr < endPtr, Porffor.fastOr(chr == 90, chr == 122))) { // Z z
      local = false;
      ptr++;
    } else if (Porffor.fastAnd(ptr < endPtr, Porffor.fastOr(chr == 43, chr == 45))) { // + -
      // +HH:mm, +HHmm or +HH
      const offsetH: number = __Porffor_date_digits(ptr + 1, 2, endPtr);
      let offsetM: number = 0;
      ptr += 3;
      if (ptr < endPtr) {
        const next: i32 = Porffor.IR.loadU8(ptr, 4);
        if (next == 58) { // :
          offsetM = __Porffor_date_digits(ptr + 1, 2, endPtr);
          ptr += 3;
        } else if (Porffor.fastAnd(next >= 48, next <= 57)) {
          offsetM = __Porffor_date_digits(ptr, 2, endPtr);
          ptr += 2;
        }
      }
      if (Porffor.fastOr(offsetH > 23, offsetM > 59)) return NaN;
      const offset: number = offsetH * 60 + offsetM;
      if (chr == 43) min -= offset;
        else min += offset;
      local = false;
    }
  }

  if (Porffor.fastOr(ptr != endPtr, m < 0, m > 11, dt < 1, dt > 31)) return NaN;

  const t: number = __ecma262_MakeDate(__ecma262_MakeDay(y, m, dt), __ecma262_MakeTime(h, min, s, milli));
  if (local) return __ecma262_TimeClip(__ecma262_UTC(t));
  return __ecma262_TimeClip(t);
};

// other formats, like v8's legacy parser
export const __Porffor_date_parseLegacy = (string: bytestring): number => {
  let ptr: i32 = Porffor.IR.ptr(string);
  const end: i32 = ptr + string.length;

  // numbers that are not times or offsets
  let first: number = 1;
  let second: number = 1;
  let third: number = 1;
  let days: i32 = 0;
  let namedMonth: number = 0;

  let h: number = 0;
  let min: number = 0;
  let s: number = 0;
  let ms: number = 0;
  let times: i32 = 0;
  let pm: i32 = -1;

  let zone: boolean = false;
  let zoneSign: number = 1;
  let zoneH: number = 0;
  let zoneMin: number = 0;
  let zoneMinNext: boolean = false;

  let numbers: boolean = false;
  while (ptr < end) {
    const chr: i32 = Porffor.IR.loadU8(ptr, 4);

    if (Porffor.fastAnd(chr >= 48, chr <= 57)) {
      numbers = true;
      let n: number = 0;
      while (ptr < end) {
        const d: i32 = Porffor.IR.loadU8(ptr, 4) - 48;
        if (Porffor.fastOr(d < 0, d > 9)) break;
        n = n * 10 + d;
        ptr++;
      }

      const next: i32 = ptr < end ? Porffor.IR.loadU8(ptr, 4) : 32;
      const minuteOrSecond: boolean = Porffor.fastAnd(Porffor.fastOr(times == 1, times == 2), n < 60);
      if (next == 58) { // :
        if (times == 0) h = n;
          else if (times == 1) min = n;
          else if (times == 2) s = n;
          else return NaN;
        times++;
        ptr++;
      } else if (zoneMinNext) {
        zoneMin = n;
        zoneMinNext = false;
      } else if (minuteOrSecond) {
        if (times == 1) min = n;
          else s = n;
        if (Porffor.fastAnd(times == 2, next == 46)) { // .
          ptr++;
          const start: i32 = ptr;
          let scale: number = 100;
          while (ptr < end) {
            const d: i32 = Porffor.IR.loadU8(ptr, 4) - 48;
            if (Porffor.fastOr(d < 0, d > 9)) break;
            ms += d * scale;
            scale = Math.floor(scale / 10);
            ptr++;
          }
          if (ptr == start) return NaN;
        } else if (Porffor.fastAnd(next > 32, next != 160, next != 43, next != 45, (next | 32) != 122)) return NaN; // nbsp + - z
        times = 4;
      } else {
        if (days == 0) first = n;
          else if (days == 1) second = n;
          else if (days == 2) third = n;
          else return NaN;
        days++;
        if (next == 45) ptr++; // -
      }
      continue;
    }

    if (Porffor.fastAnd((chr | 32) >= 97, (chr | 32) <= 122)) {
      const word: i32 = ptr;
      while (ptr < end) {
        const c: i32 = Porffor.IR.loadU8(ptr, 4) | 32;
        if (Porffor.fastOr(c < 97, c > 122)) break;
        ptr++;
      }
      const len: i32 = ptr - word;
      const c0: i32 = chr | 32;
      const c1: i32 = len > 1 ? Porffor.IR.loadU8(word, 5) | 32 : 0;
      const c2: i32 = len > 2 ? Porffor.IR.loadU8(word, 6) | 32 : 0;

      let month: number = 0;
      const months: bytestring = 'janfebmaraprmayjunjulaugsepoctnovdec';
      for (let k: i32 = 0; k < 12; k++) {
        const p: i32 = Porffor.IR.ptr(months) + k * 3;
        if (Porffor.fastAnd(Porffor.IR.loadU8(p, 4) == c0, Porffor.IR.loadU8(p, 5) == c1, Porffor.IR.loadU8(p, 6) == c2)) month = k + 1;
      }
      if (month > 0) {
        namedMonth = month;
        if (Porffor.fastAnd(ptr < end, Porffor.IR.loadU8(ptr, 4) == 45)) ptr++; // -
        continue;
      }

      if (Porffor.fastAnd(times > 0, len == 2, c1 == 109, Porffor.fastOr(c0 == 97, c0 == 112))) { // am pm
        pm = c0 == 112 ? 1 : 0;
        continue;
      }

      const us: number = c0 == 101 ? 5 : c0 == 99 ? 6 : c0 == 109 ? 7 : c0 == 112 ? 8 : 0;
      const usZone: boolean = Porffor.fastAnd(len == 3, us != 0, Porffor.fastOr(c1 == 115, c1 == 100), c2 == 116); // est pdt ...
      const utc: boolean = Porffor.fastOr(
        Porffor.fastAnd(len == 1, c0 == 122), // z
        Porffor.fastAnd(c0 == 117, c1 == 116, Porffor.fastOr(len == 2, Porffor.fastAnd(len == 3, c2 == 99))), // ut utc
        Porffor.fastAnd(len == 3, c0 == 103, c1 == 109, c2 == 116)); // gmt
      if (Porffor.fastAnd(numbers, Porffor.fastOr(usZone, utc))) {
        zone = true;
        zoneSign = usZone ? -1 : 1;
        zoneH = 0;
        if (usZone) zoneH = c1 == 100 ? us - 1 : us;
        zoneMin = 0;
        continue;
      }

      // other words only go before numbers
      if (numbers) return NaN;
      if (ptr < end) if (Porffor.fastAnd(Porffor.IR.loadU8(ptr, 4) >= 48, Porffor.IR.loadU8(ptr, 4) <= 57)) return NaN;
      continue;
    }

    ptr++;
    if (Porffor.fastOr(chr == 43, chr == 45)) { // + -
      if (times == 0) if (!zone || zoneH != 0 || zoneMin != 0) {
        if (numbers) return NaN;
        continue;
      }

      const start: i32 = ptr;
      let n: number = 0;
      while (ptr < end) {
        const d: i32 = Porffor.IR.loadU8(ptr, 4) - 48;
        if (Porffor.fastOr(d < 0, d > 9)) break;
        n = n * 10 + d;
        ptr++;
      }
      const digits: i32 = ptr - start;
      zone = true;
      zoneSign = 1;
      if (chr == 45) zoneSign = -1;
      zoneH = n;
      zoneMin = 0;
      if (Porffor.fastAnd(ptr < end, Porffor.IR.loadU8(ptr, 4) == 58)) { // :
        zoneMinNext = true;
      } else if (Porffor.fastOr(digits == 3, digits == 4)) {
        zoneH = Math.floor(n / 100);
        zoneMin = n % 100;
      } else if (Porffor.fastOr(digits == 0, digits > 4)) return NaN;
      continue;
    }

    if (chr == 41) if (numbers) return NaN; // )
    if (chr == 40) { // ( comment )
      let open: i32 = 1;
      while (Porffor.fastAnd(ptr < end, open > 0)) {
        const c: i32 = Porffor.IR.loadU8(ptr++, 4);
        if (c == 40) open++;
          else if (c == 41) open--;
      }
    }
  }

  if (days == 0) return NaN;

  let y: number;
  let m: number;
  let dt: number;
  const yearFirst: boolean = Porffor.fastOr(first < 1, first > 31);
  if (namedMonth > 0) {
    m = namedMonth;
    y = yearFirst ? first : second;
    dt = yearFirst ? second : first;
  } else {
    y = yearFirst ? first : third;
    m = yearFirst ? second : first;
    dt = yearFirst ? third : second;
  }
  if (y < 50) y += 2000;
    else if (y < 100) y += 1900;
  if (Porffor.fastOr(m < 1, m > 12, dt < 1, dt > 31)) return NaN;

  if (pm >= 0) {
    if (h > 12) return NaN;
    h = h % 12 + pm * 12;
  }
  if (Porffor.fastOr(h > 24, min > 59, s > 59, Porffor.fastAnd(h == 24, min + s + ms > 0))) return NaN;

  const t: number = __ecma262_MakeDate(__ecma262_MakeDay(y, m - 1, dt), __ecma262_MakeTime(h, min, s, ms));
  if (!zone) return __ecma262_TimeClip(__ecma262_UTC(t));
  return __ecma262_TimeClip(t - zoneSign * (zoneH * 60 + zoneMin) * 60000);
};

// 21.4.3.2 Date.parse (string)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.parse
export const __Date_parse = (string: any): i64 | NaN => {
  let str: any = ecma262.ToString(string);
  if (Porffor.type(str) == Porffor.TYPES.string) {
    // dates are ascii, but \u202f and the like can separate them
    const wide: string = str;
    const len: i32 = wide.length;
    const bytes: bytestring = Porffor.malloc(4 + len);
    bytes.length = len;
    for (let i: i32 = 0; i < len; i++) {
      const c: i32 = wide.charCodeAt(i);
      Porffor.IR.storeU8(Porffor.IR.ptr(bytes) + i, 4, c > 255 ? 32 : c);
    }
    str = bytes;
  }

  const t: number = __ecma262_ParseDTSF(str);
  if (!Number.isNaN(t)) return t;
  return __Porffor_date_parseLegacy(str);
};


export const __Porffor_date_read = (date: any): number => {
  if (Porffor.type(date) != Porffor.TYPES.date) throw TypeError('Date prototype methods require this to be a Date object');
  return Porffor.IR.loadF64(date, 0);
};

export const __Porffor_date_write = (date: any, val: number) => {
  if (Porffor.type(date) != Porffor.TYPES.date) throw TypeError('Date prototype methods require this to be a Date object');
  Porffor.IR.storeF64(date, 0, val);
};


// 21.4.4 Properties of the Date Prototype Object
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-properties-of-the-date-prototype-object

// 21.4.4.2 Date.prototype.getDate ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.getdate
export const __Date_prototype_getDate = function (this: any): u8 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 5. Return DateFromTime(LocalTime(t)).
  return __ecma262_DateFromTime(__ecma262_LocalTime(t));
};

// 21.4.4.3 Date.prototype.getDay ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.getday
export const __Date_prototype_getDay = function (this: any): u8 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 5. Return WeekDay(LocalTime(t)).
  return __ecma262_WeekDay(__ecma262_LocalTime(t));
};

// 21.4.4.4 Date.prototype.getFullYear ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.getfullyear
export const __Date_prototype_getFullYear = function (this: any): i32 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 5. Return YearFromTime(LocalTime(t)).
  return __ecma262_YearFromTime(__ecma262_LocalTime(t));
};

// B.2.3.1 Date.prototype.getYear ()
// https://tc39.es/ecma262/multipage/additional-ecmascript-features-for-web-browsers.html#sec-date.prototype.getyear
export const __Date_prototype_getYear = function (this: any): i32 | NaN {
  // 1. Let dateObj be the this value.
  // 2. Perform ? RequireInternalSlot(dateObj, [[DateValue]]).
  // 3. Let tv be dateObj.[[DateValue]].
  const tv: number = __Porffor_date_read(this);

  // 4. If tv is NaN, return NaN.
  if (Number.isNaN(tv)) return NaN;

  // 5. Return YearFromTime(LocalTime(tv)) - 1900.
  return __ecma262_YearFromTime(__ecma262_LocalTime(tv)) - 1900;
};

// 21.4.4.5 Date.prototype.getHours ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.gethours
export const __Date_prototype_getHours = function (this: any): u8 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 5. Return HourFromTime(LocalTime(t)).
  return __ecma262_HourFromTime(__ecma262_LocalTime(t));
};

// 21.4.4.6 Date.prototype.getMilliseconds ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.getmilliseconds
export const __Date_prototype_getMilliseconds = function (this: any): u16 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 5. Return msFromTime(LocalTime(t)).
  return __ecma262_msFromTime(__ecma262_LocalTime(t));
};

// 21.4.4.7 Date.prototype.getMinutes ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.getminutes
export const __Date_prototype_getMinutes = function (this: any): u8 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 5. Return MinFromTime(LocalTime(t)).
  return __ecma262_MinFromTime(__ecma262_LocalTime(t));
};

// 21.4.4.8 Date.prototype.getMonth ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.getmonth
export const __Date_prototype_getMonth = function (this: any): u8 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 5. Return MonthFromTime(LocalTime(t)).
  return __ecma262_MonthFromTime(__ecma262_LocalTime(t));
};

// 21.4.4.9 Date.prototype.getSeconds ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.getseconds
export const __Date_prototype_getSeconds = function (this: any): u8 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 5. Return SecFromTime(LocalTime(t)).
  return __ecma262_SecFromTime(__ecma262_LocalTime(t));
};

// 21.4.4.10 Date.prototype.getTime ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.gettime
export const __Date_prototype_getTime = function (this: any): i64 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Return dateObject.[[DateValue]].
  return __Porffor_date_read(this);
};

// 21.4.4.11 Date.prototype.getTimezoneOffset ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.gettimezoneoffset
export const __Date_prototype_getTimezoneOffset = function (this: any): number {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 5. Return (t - LocalTime(t)) / msPerMinute.
  // whole minutes like V8
  return ((t - __ecma262_LocalTime(t)) / 60000) | 0;
};

// 21.4.4.12 Date.prototype.getUTCDate ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.getutcdate
export const __Date_prototype_getUTCDate = function (this: any): u8 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 5. Return DateFromTime(t).
  return __ecma262_DateFromTime(t);
};

// 21.4.4.13 Date.prototype.getUTCDay ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.getutcday
export const __Date_prototype_getUTCDay = function (this: any): u8 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 5. Return WeekDay(t).
  return __ecma262_WeekDay(t);
};

// 21.4.4.14 Date.prototype.getUTCFullYear ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.getutcfullyear
export const __Date_prototype_getUTCFullYear = function (this: any): i32 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 5. Return YearFromTime(t).
  return __ecma262_YearFromTime(t);
};

// 21.4.4.15 Date.prototype.getUTCHours ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.getutchours
export const __Date_prototype_getUTCHours = function (this: any): u8 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 5. Return HourFromTime(t).
  return __ecma262_HourFromTime(t);
};

// 21.4.4.16 Date.prototype.getUTCMilliseconds ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.getutcmilliseconds
export const __Date_prototype_getUTCMilliseconds = function (this: any): u16 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 5. Return msFromTime(t).
  return __ecma262_msFromTime(t);
};

// 21.4.4.17 Date.prototype.getUTCMinutes ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.getutcminutes
export const __Date_prototype_getUTCMinutes = function (this: any): u8 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 5. Return MinFromTime(t).
  return __ecma262_MinFromTime(t);
};

// 21.4.4.18 Date.prototype.getUTCMonth ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.getutcmonth
export const __Date_prototype_getUTCMonth = function (this: any): u8 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 5. Return MonthFromTime(t).
  return __ecma262_MonthFromTime(t);
};

// 21.4.4.19 Date.prototype.getUTCSeconds ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.getutcseconds
export const __Date_prototype_getUTCSeconds = function (this: any): u8 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 5. Return SecFromTime(t).
  return __ecma262_SecFromTime(t);
};


// 21.4.4.20 Date.prototype.setDate (date)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.setdate
export const __Date_prototype_setDate = function (this: any, date: any): i64 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  let t: number = __Porffor_date_read(this);

  // 4. Let dt be ? ToNumber(date).
  const dt: number = ecma262.ToNumber(date);

  // 5. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 6. Set t to LocalTime(t).
  t = __ecma262_LocalTime(t);

  // 7. Let newDate be MakeDate(MakeDay(YearFromTime(t), MonthFromTime(t), dt), TimeWithinDay(t)).
  const newDate: number = __ecma262_MakeDate(__ecma262_MakeDay(__ecma262_YearFromTime(t), __ecma262_MonthFromTime(t), dt), __ecma262_TimeWithinDay(t));

  // 8. Let u be TimeClip(UTC(newDate)).
  const u: number = __ecma262_TimeClip(__ecma262_UTC(newDate));

  // 9. Set dateObject.[[DateValue]] to u.
  __Porffor_date_write(this, u);

  // 10. Return u.
  return u;
};

// 21.4.4.21 Date.prototype.setFullYear (year [, month [, date ]])
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.setfullyear
export const __Date_prototype_setFullYear = function (this: any, _argc: i32, year: any, month: any, date: any): i64 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  let t: number = __Porffor_date_read(this);

  // 4. Let y be ? ToNumber(year).
  const y: number = ecma262.ToNumber(year);

  // 5. If t is NaN, set t to +0𝔽; otherwise, set t to LocalTime(t).
  if (Number.isNaN(t)) t = 0;
    else t = __ecma262_LocalTime(t);

  // 6. If month is not present, let m be MonthFromTime(t); otherwise, let m be ? ToNumber(month).
  let m: number;
  if (_argc <= 1) m = __ecma262_MonthFromTime(t);
    else m = ecma262.ToNumber(month);

  // 7. If date is not present, let dt be DateFromTime(t); otherwise, let dt be ? ToNumber(date).
  let dt: number;
  if (_argc <= 2) dt = __ecma262_DateFromTime(t);
    else dt = ecma262.ToNumber(date);

  // 8. Let newDate be MakeDate(MakeDay(y, m, dt), TimeWithinDay(t)).
  const newDate: number = __ecma262_MakeDate(__ecma262_MakeDay(y, m, dt), __ecma262_TimeWithinDay(t));

  // 9. Let u be TimeClip(UTC(newDate)).
  const u: number = __ecma262_TimeClip(__ecma262_UTC(newDate));

  // 10. Set dateObject.[[DateValue]] to u.
  __Porffor_date_write(this, u);

  // 11. Return u.
  return u;
};

// B.2.3.2 Date.prototype.setYear (year)
// https://tc39.es/ecma262/multipage/additional-ecmascript-features-for-web-browsers.html#sec-date.prototype.setyear
export const __Date_prototype_setYear = function (this: any, year: any): i64 | NaN {
  // 1. Let dateObj be the this value.
  // 2. Perform ? RequireInternalSlot(dateObj, [[DateValue]]).
  // 3. Let time be dateObj.[[DateValue]].
  let time: number = __Porffor_date_read(this);

  // 4. Let year be ? ToNumber(year).
  year = ecma262.ToNumber(year);

  // 5. If time is NaN, set time to +0; else set time to LocalTime(time).
  if (Number.isNaN(time)) time = 0;
    else time = __ecma262_LocalTime(time);

  // 6. Let fullYear be MakeFullYear(year).
  const fullYear: number = __ecma262_MakeFullYear(year);

  // 7. Let day be MakeDay(fullYear, MonthFromTime(time), DateFromTime(time)).
  const day: number = __ecma262_MakeDay(fullYear, __ecma262_MonthFromTime(time), __ecma262_DateFromTime(time));

  // 8. Let date be MakeDate(day, TimeWithinDay(time)).
  const date: number = __ecma262_MakeDate(day, __ecma262_TimeWithinDay(time));

  // 9. Let utcTimestamp be TimeClip(UTC(date)).
  const utcTimestamp: number = __ecma262_TimeClip(__ecma262_UTC(date));

  // 10. Set dateObj.[[DateValue]] to utcTimestamp.
  __Porffor_date_write(this, utcTimestamp);

  // 11. Return utcTimestamp.
  return utcTimestamp;
};

// 21.4.4.22 Date.prototype.setHours (hour [, min [, sec [, ms ]]])
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.sethours
export const __Date_prototype_setHours = function (this: any, _argc: i32, hour: any, min: any, sec: any, ms: any): i64 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  let t: number = __Porffor_date_read(this);

  // 4. Let h be ? ToNumber(hour).
  const h: number = ecma262.ToNumber(hour);

  // 9. Set t to LocalTime(t).
  t = __ecma262_LocalTime(t);

  // 5. If min is present, let m be ? ToNumber(min).
  let m: number;
  if (_argc > 1) m = ecma262.ToNumber(min);
    // 10. If min is not present, let m be MinFromTime(t).
    else m = __ecma262_MinFromTime(t);

  // 6. If sec is present, let s be ? ToNumber(sec).
  let s: number;
  if (_argc > 2) s = ecma262.ToNumber(sec);
    // 11. If sec is not present, let s be SecFromTime(t).
    else s = __ecma262_SecFromTime(t);

  // 7. If ms is present, let milli be ? ToNumber(ms).
  let milli: number;
  if (_argc > 3) milli = ecma262.ToNumber(ms);
    // 12. If ms is not present, let milli be msFromTime(t).
    else milli = __ecma262_msFromTime(t);

  // 8. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 13. Let date be MakeDate(Day(t), MakeTime(h, m, s, milli)).
  const date: number = __ecma262_MakeDate(__ecma262_Day(t), __ecma262_MakeTime(h, m, s, milli));

  // 14. Let u be TimeClip(UTC(date)).
  const u: number = __ecma262_TimeClip(__ecma262_UTC(date));

  // 15. Set dateObject.[[DateValue]] to u.
  __Porffor_date_write(this, u);

  // 16. Return u.
  return u;
};

// 21.4.4.23 Date.prototype.setMilliseconds (ms)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.setmilliseconds
export const __Date_prototype_setMilliseconds = function (this: any, ms: any): i64 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  let t: number = __Porffor_date_read(this);

  // ignore old-style spec setting arg instead of having let
  // 4. Set ms to ? ToNumber(ms).
  const milli: number = ecma262.ToNumber(ms);

  // 5. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 6. Set t to LocalTime(t).
  t = __ecma262_LocalTime(t);

  // 7. Let time be MakeTime(HourFromTime(t), MinFromTime(t), SecFromTime(t), ms).
  const time: number = __ecma262_MakeTime(__ecma262_HourFromTime(t), __ecma262_MinFromTime(t), __ecma262_SecFromTime(t), milli);

  // 8. Let u be TimeClip(UTC(MakeDate(Day(t), time))).
  const u: number = __ecma262_TimeClip(__ecma262_UTC(__ecma262_MakeDate(__ecma262_Day(t), time)));

  // 9. Set dateObject.[[DateValue]] to u.
  __Porffor_date_write(this, u);

  // 10. Return u.
  return u;
};

// 21.4.4.24 Date.prototype.setMinutes (min [, sec [, ms ]])
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.setminutes
export const __Date_prototype_setMinutes = function (this: any, _argc: i32, min: any, sec: any, ms: any): i64 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  let t: number = __Porffor_date_read(this);

  // 4. Let m be ? ToNumber(min).
  const m: number = ecma262.ToNumber(min);

  // 8. Set t to LocalTime(t).
  t = __ecma262_LocalTime(t);

  // 5. If sec is present, let s be ? ToNumber(sec).
  let s: number;
  if (_argc > 1) s = ecma262.ToNumber(sec);
    // 9. If sec is not present, let s be SecFromTime(t).
    else s = __ecma262_SecFromTime(t);

  // 6. If ms is present, let milli be ? ToNumber(ms).
  let milli: number;
  if (_argc > 2) milli = ecma262.ToNumber(ms);
    // 10. If ms is not present, let milli be msFromTime(t).
    else milli = __ecma262_msFromTime(t);

  // 7. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 11. Let date be MakeDate(Day(t), MakeTime(HourFromTime(t), m, s, milli)).
  const date: number = __ecma262_MakeDate(__ecma262_Day(t), __ecma262_MakeTime(__ecma262_HourFromTime(t), m, s, milli));

  // 12. Let u be TimeClip(UTC(date)).
  const u: number = __ecma262_TimeClip(__ecma262_UTC(date));

  // 13. Set dateObject.[[DateValue]] to u.
  __Porffor_date_write(this, u);

  // 14. Return u.
  return u;
};

// 21.4.4.25 Date.prototype.setMonth (month [, date ])
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.setmonth
export const __Date_prototype_setMonth = function (this: any, _argc: i32, month: any, date: any): i64 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  let t: number = __Porffor_date_read(this);

  // 4. Let m be ? ToNumber(month).
  const m: number = ecma262.ToNumber(month);

  // 7. Set t to LocalTime(t).
  t = __ecma262_LocalTime(t);

  // 5. If date is present, let dt be ? ToNumber(date).
  let dt: number;
  if (_argc > 1) dt = ecma262.ToNumber(date);
  // 8. If date is not present, let dt be DateFromTime(t).
    else dt = __ecma262_DateFromTime(t);

  // 6. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 9. Let newDate be MakeDate(MakeDay(YearFromTime(t), m, dt), TimeWithinDay(t)).
  const newDate: number = __ecma262_MakeDate(__ecma262_MakeDay(__ecma262_YearFromTime(t), m, dt), __ecma262_TimeWithinDay(t));

  // 10. Let u be TimeClip(UTC(newDate)).
  const u: number = __ecma262_TimeClip(__ecma262_UTC(newDate));

  // 11. Set dateObject.[[DateValue]] to u.
  __Porffor_date_write(this, u);

  // 12. Return u.
  return u;
};

// 21.4.4.26 Date.prototype.setSeconds (sec [, ms ])
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.setseconds
export const __Date_prototype_setSeconds = function (this: any, _argc: i32, sec: any, ms: any): i64 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  let t: number = __Porffor_date_read(this);

  // 4. Let s be ? ToNumber(sec).
  const s: number = ecma262.ToNumber(sec);

  // 7. Set t to LocalTime(t).
  t = __ecma262_LocalTime(t);

  // 5. If ms is present, let milli be ? ToNumber(ms).
  let milli: number;
  if (_argc > 1) milli = ecma262.ToNumber(ms);
    // 8. If ms is not present, let milli be msFromTime(t).
    else milli = __ecma262_msFromTime(t);

  // 6. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 9. Let date be MakeDate(Day(t), MakeTime(HourFromTime(t), MinFromTime(t), s, milli)).
  const date: number = __ecma262_MakeDate(__ecma262_Day(t), __ecma262_MakeTime(__ecma262_HourFromTime(t), __ecma262_MinFromTime(t), s, milli));

  // 10. Let u be TimeClip(UTC(date)).
  const u: number = __ecma262_TimeClip(__ecma262_UTC(date));

  // 11. Set dateObject.[[DateValue]] to u.
  __Porffor_date_write(this, u);

  // 12. Return u.
  return u;
};


// 21.4.4.27 Date.prototype.setTime (time)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.settime
export const __Date_prototype_setTime = function (this: any, time: any): i64 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // extra check here to check ensure this type before coerce as only function where coerce is done before any true read
  if (Porffor.type(this) != Porffor.TYPES.date) throw TypeError('Date prototype methods require this to be a Date object');

  // 3. Let t be ? ToNumber(time).
  const t: number = ecma262.ToNumber(time);

  // 4. Let v be TimeClip(t).
  const v: number = __ecma262_TimeClip(t);

  // 5. Set dateObject.[[DateValue]] to v
  __Porffor_date_write(this, v);

  // 6. Return v.
  return v;
};

// 21.4.4.28 Date.prototype.setUTCDate (date)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.setutcdate
export const __Date_prototype_setUTCDate = function (this: any, date: any): i64 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  const t: number = __Porffor_date_read(this);

  // 4. Let dt be ? ToNumber(date).
  const dt: number = ecma262.ToNumber(date);

  // 5. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 6. Let newDate be MakeDate(MakeDay(YearFromTime(t), MonthFromTime(t), dt), TimeWithinDay(t)).
  const newDate: number = __ecma262_MakeDate(__ecma262_MakeDay(__ecma262_YearFromTime(t), __ecma262_MonthFromTime(t), dt), __ecma262_TimeWithinDay(t));

  // 7. Let v be TimeClip(newDate).
  const v: number = __ecma262_TimeClip(newDate);

  // 8. Set dateObject.[[DateValue]] to v.
  __Porffor_date_write(this, v);

  // 9. Return v.
  return v;
};

// 21.4.4.29 Date.prototype.setUTCFullYear (year [, month [, date ]])
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.setutcfullyear
export const __Date_prototype_setUTCFullYear = function (this: any, _argc: i32, year: any, month: any, date: any): i64 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  let t: number = __Porffor_date_read(this);

  // 4. If t is NaN, set t to +0𝔽.
  if (Number.isNaN(t)) t = 0;

  // 5. Let y be ? ToNumber(year).
  const y: number = ecma262.ToNumber(year);

  // 6. If month is not present, let m be MonthFromTime(t); otherwise, let m be ? ToNumber(month).
  let m: number;
  if (_argc <= 1) m = __ecma262_MonthFromTime(t);
    else m = ecma262.ToNumber(month);

  // 7. If date is not present, let dt be DateFromTime(t); otherwise, let dt be ? ToNumber(date).
  let dt: number;
  if (_argc <= 2) dt = __ecma262_DateFromTime(t);
    else dt = ecma262.ToNumber(date);

  // 8. Let newDate be MakeDate(MakeDay(y, m, dt), TimeWithinDay(t)).
  const newDate: number = __ecma262_MakeDate(__ecma262_MakeDay(y, m, dt), __ecma262_TimeWithinDay(t));

  // 9. Let v be TimeClip(newDate).
  const v: number = __ecma262_TimeClip(newDate);

  // 10. Set dateObject.[[DateValue]] to v.
  __Porffor_date_write(this, v);

  // 11. Return v.
  return v;
};

// 21.4.4.30 Date.prototype.setUTCHours (hour [, min [, sec [, ms ]]])
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.setutchours
export const __Date_prototype_setUTCHours = function (this: any, _argc: i32, hour: any, min: any, sec: any, ms: any): i64 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  let t: number = __Porffor_date_read(this);

  // 4. Let h be ? ToNumber(hour).
  const h: number = ecma262.ToNumber(hour);

  // 5. If min is present, let m be ? ToNumber(min).
  let m: number;
  if (_argc > 1) m = ecma262.ToNumber(min);
    // 9. If min is not present, let m be MinFromTime(t).
    else m = __ecma262_MinFromTime(t);

  // 6. If sec is present, let s be ? ToNumber(sec).
  let s: number;
  if (_argc > 2) s = ecma262.ToNumber(sec);
    // 10. If sec is not present, let s be SecFromTime(t).
    else s = __ecma262_SecFromTime(t);

  // 7. If ms is present, let milli be ? ToNumber(ms).
  let milli: number;
  if (_argc > 3) milli = ecma262.ToNumber(ms);
    // 11. If ms is not present, let milli be msFromTime(t).
    else milli = __ecma262_msFromTime(t);

  // 8. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 12. Let date be MakeDate(Day(t), MakeTime(h, m, s, milli)).
  const date: number = __ecma262_MakeDate(__ecma262_Day(t), __ecma262_MakeTime(h, m, s, milli));

  // 13. Let v be TimeClip(date).
  const v: number = __ecma262_TimeClip(date);

  // 14. Set dateObject.[[DateValue]] to v.
  __Porffor_date_write(this, v);

  // 15. Return v.
  return v;
};

// 21.4.4.31 Date.prototype.setUTCMilliseconds (ms)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.setutcmilliseconds
export const __Date_prototype_setUTCMilliseconds = function (this: any, ms: any): i64 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  let t: number = __Porffor_date_read(this);

  // ignore old-style spec setting arg instead of having let
  // 4. Set ms to ? ToNumber(ms).
  const milli: number = ecma262.ToNumber(ms);

  // 5. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 6. Let time be MakeTime(HourFromTime(t), MinFromTime(t), SecFromTime(t), ms).
  const time: number = __ecma262_MakeTime(__ecma262_HourFromTime(t), __ecma262_MinFromTime(t), __ecma262_SecFromTime(t), milli);

  // 7. Let v be TimeClip(MakeDate(Day(t), time)).
  const v: number = __ecma262_TimeClip(__ecma262_MakeDate(__ecma262_Day(t), time));

  // 8. Set dateObject.[[DateValue]] to v.
  __Porffor_date_write(this, v);

  // 10. Return v.
  return v;
};

// 21.4.4.32 Date.prototype.setUTCMinutes (min [, sec [, ms ]])
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.setutcminutes
export const __Date_prototype_setUTCMinutes = function (this: any, _argc: i32, min: any, sec: any, ms: any): i64 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  let t: number = __Porffor_date_read(this);

  // 4. Let m be ? ToNumber(min).
  const m: number = ecma262.ToNumber(min);

  // 5. If sec is present, let s be ? ToNumber(sec).
  let s: number;
  if (_argc > 1) s = ecma262.ToNumber(sec);
    // 8. If sec is not present, let s be SecFromTime(t).
    else s = __ecma262_SecFromTime(t);

  // 6. If ms is present, let milli be ? ToNumber(ms).
  let milli: number;
  if (_argc > 2) milli = ecma262.ToNumber(ms);
    // 9. If ms is not present, let milli be msFromTime(t).
    else milli = __ecma262_msFromTime(t);

  // 7. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 10. Let date be MakeDate(Day(t), MakeTime(HourFromTime(t), m, s, milli)).
  const date: number = __ecma262_MakeDate(__ecma262_Day(t), __ecma262_MakeTime(__ecma262_HourFromTime(t), m, s, milli));

  // 11. Let v be TimeClip(date).
  const v: number = __ecma262_TimeClip(date);

  // 12. Set dateObject.[[DateValue]] to v.
  __Porffor_date_write(this, v);

  // 13. Return v.
  return v;
};

// 21.4.4.33 Date.prototype.setUTCMonth (month [, date ])
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.setutcmonth
export const __Date_prototype_setUTCMonth = function (this: any, _argc: i32, month: any, date: any): i64 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  let t: number = __Porffor_date_read(this);

  // 4. Let m be ? ToNumber(month).
  const m: number = ecma262.ToNumber(month);

  // 5. If date is present, let dt be ? ToNumber(date).
  let dt: number;
  if (_argc > 1) dt = ecma262.ToNumber(date);
  // 7. If date is not present, let dt be DateFromTime(t).
    else dt = __ecma262_DateFromTime(t);

  // 6. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 8. Let newDate be MakeDate(MakeDay(YearFromTime(t), m, dt), TimeWithinDay(t)).
  const newDate: number = __ecma262_MakeDate(__ecma262_MakeDay(__ecma262_YearFromTime(t), m, dt), __ecma262_TimeWithinDay(t));

  // 9. Let v be TimeClip(newDate).
  const v: number = __ecma262_TimeClip(newDate);

  // 10. Set dateObject.[[DateValue]] to v.
  __Porffor_date_write(this, v);

  // 11. Return v.
  return v;
};

// 21.4.4.34 Date.prototype.setUTCSeconds (sec [, ms ])
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.setutcseconds
export const __Date_prototype_setUTCSeconds = function (this: any, _argc: i32, sec: any, ms: any): i64 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let t be dateObject.[[DateValue]].
  let t: number = __Porffor_date_read(this);

  // 4. Let s be ? ToNumber(sec).
  const s: number = ecma262.ToNumber(sec);

  // 5. If ms is present, let milli be ? ToNumber(ms).
  let milli: number;
  if (_argc > 1) milli = ecma262.ToNumber(ms);

  // 6. If t is NaN, return NaN.
  if (Number.isNaN(t)) return NaN;

  // 7. If ms is not present, let milli be msFromTime(t).
  if (_argc <= 1) milli = __ecma262_msFromTime(t);

  // 8. Let date be MakeDate(Day(t), MakeTime(HourFromTime(t), MinFromTime(t), s, milli)).
  const date: number = __ecma262_MakeDate(__ecma262_Day(t), __ecma262_MakeTime(__ecma262_HourFromTime(t), __ecma262_MinFromTime(t), s, milli));

  // 9. Let v be TimeClip(date).
  const v: number = __ecma262_TimeClip(date);

  // 10. Set dateObject.[[DateValue]] to v.
  __Porffor_date_write(this, v);

  // 11. Return v.
  return v;
};


// 21.4.1.32 Date Time String Format
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date-time-string-format
// The format is as follows: YYYY-MM-DDTHH:mm:ss.sssZ
// YYYY 	is the year in the proleptic Gregorian calendar as four decimal digits from 0000 to 9999, or as an expanded year of "+" or "-" followed by six decimal digits.
// - 	"-" (hyphen) appears literally twice in the string.
// MM 	is the month of the year as two decimal digits from 01 (January) to 12 (December).
// DD 	is the day of the month as two decimal digits from 01 to 31.
// T 	"T" appears literally in the string, to indicate the beginning of the time element.
// HH 	is the number of complete hours that have passed since midnight as two decimal digits from 00 to 24.
// : 	":" (colon) appears literally twice in the string.
// mm 	is the number of complete minutes since the start of the hour as two decimal digits from 00 to 59.
// ss 	is the number of complete seconds since the start of the minute as two decimal digits from 00 to 59.
// . 	"." (dot) appears literally in the string.
// sss 	is the number of complete milliseconds since the start of the second as three decimal digits.
// Z 	is the UTC offset representation specified as "Z" (for UTC with no offset) or as either "+" or "-" followed by a time expression HH:mm (a subset of the time zone offset string format for indicating local time ahead of or behind UTC, respectively)

// fast appending string
export const __Porffor_bytestring_appendStr = (str: bytestring, appendage: bytestring): i32 => {
  const strLen: i32 = str.length;
  const appendageLen: i32 = appendage.length;
  let strPtr: i32 = Porffor.IR.ptr(str) + strLen;
  let appendagePtr: i32 = Porffor.IR.ptr(appendage);
  let endPtr: i32 = appendagePtr + appendageLen;

  while (appendagePtr < endPtr) {
    Porffor.IR.storeU8(strPtr++, 4, Porffor.IR.loadU8(appendagePtr++, 4));
  }

  str.length = strLen + appendageLen;
  return 1;
};

// fast appending single character
export const __Porffor_bytestring_appendChar = (str: bytestring, char: i32): i32 => {
  const len: i32 = str.length;
  Porffor.IR.storeU8(Porffor.IR.ptr(str) + len, 4, char);
  str.length = len + 1;
  return 1;
};

export const __Porffor_bytestring_append2Char = (str: bytestring, char1: i32, char2: i32): i32 => {
  const len: i32 = str.length;
  Porffor.IR.storeU8(Porffor.IR.ptr(str) + len, 4, char1);
  Porffor.IR.storeU8(Porffor.IR.ptr(str) + len + 1, 4, char2);
  str.length = len + 2;
  return 1;
};


// fast appending padded number
export const __Porffor_bytestring_appendPadNum = (str: bytestring, num: number, len: number): i32 => {
  const n: i32 = num;
  const start: i32 = Porffor.IR.ptr(str) + str.length;
  let digits: i32 = len;
  Porffor.c`{
    u32 u = (u32)${n}, need = 1;
    for (u32 r = u; r >= 10u; r /= 10u) need++;
    if (need > (u32)${digits}) ${digits} = (i32)need;
    for (i32 i = ${digits}; i > 0; u /= 10u) MEM[(u32)${start} + 3 + i--] = (u8)(48u + u % 10u);
  }`;

  str.length += digits;
  return 1;
};

// Timestamp to UTC DTSF
export const __ecma262_ToUTCDTSF = (t: number): bytestring => {
  const tv: f64 = t;
  const out: bytestring = Porffor.malloc(34);
  const start: i32 = out as i32;
  let len: i32 = 0;
  // https://howardhinnant.github.io/date_algorithms.html#civil_from_days
  Porffor.c`{
    const i64 ms = (i64)${tv};
    i64 day = ms / 86400000;
    i32 rest = (i32)(ms - day * 86400000);
    if (rest < 0) { rest += 86400000; day--; }
    day += 719468;
    const i64 era = (day >= 0 ? day : day - 146096) / 146097;
    const u32 doe = (u32)(day - era * 146097), yoe = (doe - doe / 1460u + doe / 36524u - doe / 146096u) / 365u;
    const u32 doy = doe - (365u * yoe + yoe / 4u - yoe / 100u), mp = (5u * doy + 2u) / 153u, month = mp < 10u ? mp + 3u : mp - 9u;
    const i32 year = (i32)(era * 400) + (i32)yoe + (month <= 2u);
    const u32 time = (u32)rest;
    u8* p = MEM + (u32)${start} + 4;
    #define PORF_PAD(v) { memcpy(p, &PORF_TWO_DIGITS[(v) * 2u], 2); p += 2; }
    if (year < 0 || year >= 10000) {
      const u32 far = (u32)(year < 0 ? -year : year);
      *p++ = year > 0 ? 43 : 45;
      PORF_PAD(far / 10000u) PORF_PAD(far / 100u % 100u) PORF_PAD(far % 100u)
    } else { PORF_PAD((u32)year / 100u) PORF_PAD((u32)year % 100u) }
    *p++ = 45; PORF_PAD(month)
    *p++ = 45; PORF_PAD(doy - (153u * mp + 2u) / 5u + 1u)
    if (time == 0u) { memcpy(p, "T00:00:00.000Z", 14); p += 14; }
      else {
        const u32 secs = time / 1000u, mins = secs / 60u, part = time - secs * 1000u;
        *p++ = 84; PORF_PAD(mins / 60u)
        *p++ = 58; PORF_PAD(mins % 60u)
        *p++ = 58; PORF_PAD(secs - mins * 60u)
        *p++ = 46; *p++ = (u8)(48u + part / 100u); PORF_PAD(part % 100u)
        *p++ = 90;
      }
    #undef PORF_PAD
    ${len} = (i32)(p - (MEM + (u32)${start} + 4));
  }`;
  Porffor.IR.storeI32(out, 0, len);
  return out;
};

// 21.4.4.36 Date.prototype.toISOString ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.toisostring
export const __Date_prototype_toISOString = function (this: any): bytestring {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let tv be dateObject.[[DateValue]].
  const tv: number = __Porffor_date_read(this);

  // 4. If tv is NaN, throw a RangeError exception.
  if (Number.isNaN(tv)) {
    throw new RangeError('Invalid time value');
  }

  // 5. Assert: tv is an integral Number.

  // 6. If tv corresponds with a year that cannot be represented in the Date Time String Format, throw a RangeError exception.
  // todo

  // 7. Return a String representation of tv in the Date Time String Format on the UTC time scale, including all format elements and the UTC offset representation "Z".
  return __ecma262_ToUTCDTSF(tv);
};

// 21.4.4.37 Date.prototype.toJSON (key)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.tojson
export const __Date_prototype_toJSON = function (this: any): this extends Date ? string | bytestring | null : any {
  // 1. Let O be ? ToObject(this value).
  const O: any = ecma262.ToObject(this);

  // 2. Let tv be ? ToPrimitive(O, number).
  const tv: any = ecma262.ToPrimitive_Number(O);

  // 3. If tv is a Number and tv is not finite, return null.
  if (Porffor.type(tv) == Porffor.TYPES.number && !Number.isFinite(tv)) return null;

  // 4. Return ? Invoke(O, "toISOString").
  const toISOString: any = __Porffor_object_get(O, 'toISOString');
  return toISOString.call(O);
};


// 21.4.4.41.1 TimeString (tv)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-timestring
export const __ecma262_TimeString = (tv: number): bytestring => {
  // we do not follow spec exactly by using number vars and appending at the end

  // 1. Let hour be ToZeroPaddedDecimalString(ℝ(HourFromTime(tv)), 2).
  const hour: number = __ecma262_HourFromTime(tv);

  // 2. Let minute be ToZeroPaddedDecimalString(ℝ(MinFromTime(tv)), 2).
  const minute: number = __ecma262_MinFromTime(tv);

  // 3. Let second be ToZeroPaddedDecimalString(ℝ(SecFromTime(tv)), 2).
  const second: number = __ecma262_SecFromTime(tv);

  // 4. Return the string-concatenation of hour, ":", minute, ":", second, the code unit 0x0020 (SPACE), and "GMT".
  const out: bytestring = Porffor.malloc(64);
  Porffor.IR.storeI32(out, 0, 0);
  __Porffor_bytestring_appendPadNum(out, hour, 2);
  __Porffor_bytestring_appendChar(out, 58); // ':'

  __Porffor_bytestring_appendPadNum(out, minute, 2);
  __Porffor_bytestring_appendChar(out, 58); // ':'

  __Porffor_bytestring_appendPadNum(out, second, 2);

  __Porffor_bytestring_appendChar(out, 32); // ' '
  __Porffor_bytestring_appendChar(out, 71); // 'G'
  __Porffor_bytestring_appendChar(out, 77); // 'M'
  __Porffor_bytestring_appendChar(out, 84); // 'T'
  return out;
};

// 21.4.4.41.2 DateString (tv)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-datestring
export const __ecma262_DateString = (tv: number): bytestring => {
  // we do not follow spec exactly by using number vars and appending at the end

  // 1. Let weekday be the Name of the entry in Table 62 with the Number WeekDay(tv).
  const weekday: bytestring = __ecma262_WeekDayName(tv);

  // 2. Let month be the Name of the entry in Table 63 with the Number MonthFromTime(tv).
  const month: bytestring = __ecma262_MonthName(tv);

  // 3. Let day be ToZeroPaddedDecimalString(ℝ(DateFromTime(tv)), 2).
  const day: number = __ecma262_DateFromTime(tv);

  // 4. Let yv be YearFromTime(tv).
  const yv: number = __ecma262_YearFromTime(tv);

  // 5. If yv is +0𝔽 or yv > +0𝔽, let yearSign be the empty String; otherwise, let yearSign be "-".
  // 6. Let paddedYear be ToZeroPaddedDecimalString(abs(ℝ(yv)), 4).
  // 7. Return the string-concatenation of weekday, the code unit 0x0020 (SPACE), month, the code unit 0x0020 (SPACE), day, the code unit 0x0020 (SPACE), yearSign, and paddedYear.
  const out: bytestring = Porffor.malloc(64);
  Porffor.IR.storeI32(out, 0, 0);

  // weekday
  __Porffor_bytestring_appendStr(out, weekday);
  __Porffor_bytestring_appendChar(out, 32); // ' '

  // month
  __Porffor_bytestring_appendStr(out, month);
  __Porffor_bytestring_appendChar(out, 32); // ' '

  // day
  __Porffor_bytestring_appendPadNum(out, day, 2);
  __Porffor_bytestring_appendChar(out, 32); // ' '

  // year
  if (yv < 0) __Porffor_bytestring_appendChar(out, 45); // sign
  __Porffor_bytestring_appendPadNum(out, Math.abs(yv), 4);
  return out;
};

// 21.4.4.41.3 TimeZoneString (tv)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-timezonestring
export const __ecma262_TimeZoneString = (tv: number) => {
  return __Porffor_date_tzString(tv);
};

// 21.4.4.41.4 ToDateString (tv)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-todatestring
export const __ecma262_ToDateString = (tv: number) => {
  // 1. If tv is NaN, return "Invalid Date".
  if (Number.isNaN(tv)) return 'Invalid Date';

  // 2. Let t be LocalTime(tv).
  const t: number = __ecma262_LocalTime(tv);

  // 3. Return the string-concatenation of DateString(t), the code unit 0x0020 (SPACE), TimeString(t), and TimeZoneString(tv).
  const out: bytestring = Porffor.malloc(80);
  Porffor.IR.storeI32(out, 0, 0);
  __Porffor_bytestring_appendStr(out, __ecma262_DateString(t));
  __Porffor_bytestring_appendChar(out, 32);

  __Porffor_bytestring_appendStr(out, __ecma262_TimeString(t));

  __Porffor_bytestring_appendStr(out, __ecma262_TimeZoneString(tv));
  return out;
};

// 21.4.4.41 Date.prototype.toString ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.tostring
export const __Date_prototype_toString = function (this: any): bytestring {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let tv be dateObject.[[DateValue]].
  const tv: number = __Porffor_date_read(this);

  // 4. Return ToDateString(tv).
  return __ecma262_ToDateString(tv);
};

// 21.4.4.42 Date.prototype.toTimeString ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.totimestring
export const __Date_prototype_toTimeString = function (this: any): bytestring {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let tv be dateObject.[[DateValue]].
  const tv: number = __Porffor_date_read(this);

  // 4. If tv is NaN, return "Invalid Date".
  if (Number.isNaN(tv)) return 'Invalid Date';

  // 5. Let t be LocalTime(tv).
  const t: number = __ecma262_LocalTime(tv);

  // 6. Return the string-concatenation of TimeString(t) and TimeZoneString(tv).
  const out: bytestring = Porffor.malloc(64);
  Porffor.IR.storeI32(out, 0, 0);
  __Porffor_bytestring_appendStr(out, __ecma262_TimeString(t));
  __Porffor_bytestring_appendStr(out, __ecma262_TimeZoneString(tv));
  return out;
};


// 21.4.4.35 Date.prototype.toDateString ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.todatestring
export const __Date_prototype_toDateString = function (this: any): bytestring {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let tv be dateObject.[[DateValue]].
  const tv: number = __Porffor_date_read(this);

  // 4. If tv is NaN, return "Invalid Date".
  if (Number.isNaN(tv)) return 'Invalid Date';

  // 5. Let t be LocalTime(tv).
  const t: number = __ecma262_LocalTime(tv);

  // 6. Return DateString(t).
  return __ecma262_DateString(t);
};

// 21.4.4.43 Date.prototype.toUTCString ()
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.toutcstring
export const __Date_prototype_toUTCString = function (this: any): bytestring {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Let tv be dateObject.[[DateValue]].
  const tv: number = __Porffor_date_read(this);

  // 4. If tv is NaN, return "Invalid Date".
  if (Number.isNaN(tv)) return 'Invalid Date';

  // 5. Let weekday be the Name of the entry in Table 62 with the Number WeekDay(tv).
  const weekday: bytestring = __ecma262_WeekDayName(tv);

  // 6. Let month be the Name of the entry in Table 63 with the Number MonthFromTime(tv).
  const month: bytestring = __ecma262_MonthName(tv);

  // 7. Let day be ToZeroPaddedDecimalString(ℝ(DateFromTime(tv)), 2).
  const day: number = __ecma262_DateFromTime(tv);

  // 8. Let yv be YearFromTime(tv).
  const yv: number = __ecma262_YearFromTime(tv);

  // 9. If yv is +0𝔽 or yv > +0𝔽, let yearSign be the empty String; otherwise, let yearSign be "-".
  // 10. Let paddedYear be ToZeroPaddedDecimalString(abs(ℝ(yv)), 4).
  // 11. Return the string-concatenation of weekday, ",", the code unit 0x0020 (SPACE),
  // day, the code unit 0x0020 (SPACE), month, the code unit 0x0020 (SPACE),
  // yearSign, paddedYear, the code unit 0x0020 (SPACE), and TimeString(tv).
  const out: bytestring = Porffor.malloc(64);
  Porffor.IR.storeI32(out, 0, 0);

  // weekday
  __Porffor_bytestring_appendStr(out, weekday);
  __Porffor_bytestring_appendChar(out, 44); // ','
  __Porffor_bytestring_appendChar(out, 32); // ' '

  // day
  __Porffor_bytestring_appendPadNum(out, day, 2);
  __Porffor_bytestring_appendChar(out, 32); // ' '

  // month
  __Porffor_bytestring_appendStr(out, month);
  __Porffor_bytestring_appendChar(out, 32); // ' '

  // year
  if (yv < 0) __Porffor_bytestring_appendChar(out, 45); // sign
  __Porffor_bytestring_appendPadNum(out, Math.abs(yv), 4);

  __Porffor_bytestring_appendChar(out, 32); // ' '
  __Porffor_bytestring_appendStr(out, __ecma262_TimeString(tv));
  return out;
};

// B.2.3.3 Date.prototype.toGMTString ()
export const __Date_prototype_toGMTString = function (this: any): bytestring {
  return Porffor.callThis(__Date_prototype_toUTCString, this);
};

// 21.4.4.38 Date.prototype.toLocaleDateString ([ reserved1 [, reserved2 ]])
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.tolocaledatestring
export const __Date_prototype_toLocaleDateString = function (this: any): bytestring {
  return Porffor.callThis(__Date_prototype_toDateString, this);
};

// 21.4.4.39 Date.prototype.toLocaleString ([ reserved1 [, reserved2 ]])
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.tolocalestring
export const __Date_prototype_toLocaleString = function (this: any): bytestring {
  return Porffor.callThis(__Date_prototype_toString, this);
};

// 21.4.4.40 Date.prototype.toLocaleTimeString ([ reserved1 [, reserved2 ]])
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date.prototype.tolocaletimestring
export const __Date_prototype_toLocaleTimeString = function (this: any): bytestring {
  return Porffor.callThis(__Date_prototype_toTimeString, this);
};

// 21.4.4.44 Date.prototype.valueOf ()
// https://tc39.es/ecma262/#sec-date.prototype.valueof
export const __Date_prototype_valueOf = function (this: any): i64 | NaN {
  // 1. Let dateObject be the this value.
  // 2. Perform ? RequireInternalSlot(dateObject, [[DateValue]]).
  // 3. Return dateObject.[[DateValue]].
  return __Porffor_date_read(this);
};

// 21.4.4.45 Date.prototype [ %Symbol.toPrimitive% ] (hint)
// https://tc39.es/ecma262/#sec-date.prototype-%symbol.toprimitive%
export const __Date_prototype_Symbol_toPrimitive = function (this: any, hint: any): undefined | null | boolean | number | bigint | symbol | string | bytestring {
  if (!Porffor.object.isObject(this)) throw new TypeError('Date.prototype[Symbol.toPrimitive] called on non-object');
  if (Porffor.fastOr(hint === 'string', hint === 'default')) return __ecma262_OrdinaryToPrimitive(this, 'string');
  if (hint === 'number') return __ecma262_OrdinaryToPrimitive(this, 'number');
  throw new TypeError('Invalid hint');
};

// 21.4.2.1 Date (...values)
// https://tc39.es/ecma262/multipage/numbers-and-dates.html#sec-date
export const Date = function (...values: any[]): bytestring | Date {
  // 1. If NewTarget is undefined, then
  if (!new.target) {
    // a. Let now be the time value (UTC) identifying the current time.
    // b. Return ToDateString(now).
    return __ecma262_ToDateString(__Date_now());
  }

  // 2. Let numberOfArgs be the number of elements in values.
  const numberOfArgs: i32 = values.length;

  let dv: number = 0;

  // 3. If numberOfArgs = 0, then
  if (numberOfArgs == 0) {
    // a. Let dv be the time value (UTC) identifying the current time.
    dv = __Date_now();
  } else if (numberOfArgs == 1) {
    // 4. Else if numberOfArgs = 1, then
    // a. Let value be values[0].
    const value: any = values[0];
    let tv: number = 0;

    // b. If value is an Object and value has a [[DateValue]] internal slot, then
    if (Porffor.type(value) == Porffor.TYPES.date) {
      // i. Let tv be value.[[DateValue]].
      tv = __Porffor_date_read(value);
    } else if (Porffor.type(value) == Porffor.TYPES.number) tv = value;
    else {
      // c. Else,
      // i. Let v be ? ToPrimitive(value).
      const v: any = ecma262.ToPrimitive(value, 'default');

      // ii. If v is a String, then
      if ((Porffor.type(v) | 0b10000000) == Porffor.TYPES.bytestring) {
        // 1. Assert: The next step never returns an abrupt completion because v is a String.

        // 2. Let tv be the result of parsing v as a date, in exactly the same manner as for the parse method (21.4.3.2).
        tv = __Date_parse(v);
      } else {
        // iii. Else,
        // 1. Let tv be ? ToNumber(v).
        tv = ecma262.ToNumber(v);
      }
    }

    // d. Let dv be TimeClip(tv).
    dv = __ecma262_TimeClip(tv);
  } else {
    // 5. Else,
    // a. Assert: numberOfArgs ≥ 2.

    // b. Let y be ? ToNumber(values[0]).
    const y: number = ecma262.ToNumber(values[0]);

    // c. Let m be ? ToNumber(values[1]).
    const m: number = ecma262.ToNumber(values[1]);

    // d. If numberOfArgs > 2, let dt be ? ToNumber(values[2]); else let dt be 1𝔽.
    let dt: number = 1;
    if (numberOfArgs > 2) dt = ecma262.ToNumber(values[2]);

    // e. If numberOfArgs > 3, let h be ? ToNumber(values[3]); else let h be +0𝔽.
    let h: number = 0;
    if (numberOfArgs > 3) h = ecma262.ToNumber(values[3]);

    // f. If numberOfArgs > 4, let min be ? ToNumber(values[4]); else let min be +0𝔽.
    let min: number = 0;
    if (numberOfArgs > 4) min = ecma262.ToNumber(values[4]);

    // g. If numberOfArgs > 5, let s be ? ToNumber(values[5]); else let s be +0𝔽.
    let s: number = 0;
    if (numberOfArgs > 5) s = ecma262.ToNumber(values[5]);

    // h. If numberOfArgs > 6, let milli be ? ToNumber(values[6]); else let milli be +0𝔽.
    let milli: number = 0;
    if (numberOfArgs > 6) milli = ecma262.ToNumber(values[6]);

    // i. Let yr be MakeFullYear(y).
    const yr: number = __ecma262_MakeFullYear(y);

    // j. Let finalDate be MakeDate(MakeDay(yr, m, dt), MakeTime(h, min, s, milli)).
    const finalDate: number = __ecma262_MakeDate(__ecma262_MakeDay(yr, m, dt), __ecma262_MakeTime(h, min, s, milli));

    // k. Let dv be TimeClip(UTC(finalDate)).
    dv = __ecma262_TimeClip(__ecma262_UTC(finalDate));
  }

  // 6. Let O be ? OrdinaryCreateFromConstructor(NewTarget, "%Date.prototype%", « [[DateValue]] »).
  const O: Date = Porffor.malloc(8);

  // 7. Set O.[[DateValue]] to dv.
  __Porffor_date_write(O, dv);

  // 8. Return O.
  return O;
};
