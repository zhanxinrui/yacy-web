// Standard 5-field cron for recrawl schedules: "min hour dom month dow".
//
// Deliberately NOT a full cron implementation. We support exactly what a
// freshness schedule needs -- `*`, `?`, literals, ranges, lists and steps,
// plus three-letter month/day names -- and reject everything else (seconds
// field, @daily macros, L/W/# modifiers) with a specific error, so a typo in
// the schedule editor surfaces as "step must be >= 1 in '*/0'" rather than a
// job that silently never fires.
//
// Kept dependency-free and side-effect-free on purpose: the whole module is
// pure functions over numbers and Date, so scripts/verify-frontier.js can
// re-implement it inline and still be checking the real semantics rather
// than a stub.
//
// Times are interpreted in the process's local timezone. For the desktop
// build that is exactly what a user means by "every night at 3am"; there is
// no user-selectable timezone to honour, and going through UTC here would
// make a nightly job silently shift by an hour twice a year.

const FIELD_SPECS = {
    minute: { min: 0, max: 59, size: 60, names: null },
    hour:   { min: 0, max: 23, size: 24, names: null },
    dom:    { min: 1, max: 31, size: 31, names: null },
    month:  {
        min: 1, max: 12, size: 12,
        names: { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 }
    },
    dow: {
        min: 0, max: 7, size: 7,   // 7 is normalised to 0, so only 7 distinct days
        names: { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 }
    }
};

/**
 * Resolve one token (a bare value or a range endpoint) to a number,
 * accepting three-letter names where the field defines them.
 */
function _value(token, names, min, max, ctx) {
    const t = String(token).trim().toLowerCase();
    let v;
    if (names && Object.prototype.hasOwnProperty.call(names, t)) {
        v = names[t];
    } else if (/^\d+$/.test(t)) {
        v = parseInt(t, 10);
    } else {
        throw new Error(`"${token}" is not a valid value in "${ctx}"`);
    }
    // Cron accepts both 0 and 7 for Sunday; collapse so the set and the
    // "is this field unrestricted" check below both see one representation.
    if (v === 7 && max === 7) v = 0;
    if (v < min || v > max) {
        throw new Error(`value ${v} is out of range ${min}-${max} in "${ctx}"`);
    }
    return v;
}

/**
 * Parse one cron field into the set of matching values.
 * Returns { set, full } where `full` means the field covered its entire
 * range -- needed because the day-of-month / day-of-week rule below
 * depends on whether the user actually restricted a field.
 */
function _parseField(raw, spec) {
    const { min, max, size, names } = spec;
    const src = String(raw == null ? '' : raw).trim();
    if (!src) throw new Error('field is empty');

    const out = new Set();
    for (const part of src.split(',')) {
        const chunk = part.trim();
        if (!chunk) throw new Error(`empty list element in "${src}"`);

        const slash = chunk.indexOf('/');
        if (chunk.indexOf('/', slash + 1) >= 0) {
            throw new Error(`more than one "/" in "${chunk}"`);
        }
        let rangePart = chunk;
        let step = 1;
        if (slash >= 0) {
            rangePart = chunk.slice(0, slash);
            const stepRaw = chunk.slice(slash + 1);
            if (!/^\d+$/.test(stepRaw)) throw new Error(`"${stepRaw}" is not a valid step in "${chunk}"`);
            step = parseInt(stepRaw, 10);
            if (step < 1) throw new Error(`step must be >= 1 in "${chunk}"`);
        }

        let lo;
        let hi;
        if (rangePart === '*' || rangePart === '?') {
            lo = min;
            hi = max;
        } else if (rangePart.includes('-')) {
            const ends = rangePart.split('-');
            if (ends.length !== 2) throw new Error(`"${rangePart}" is not a valid range`);
            lo = _value(ends[0], names, min, max, chunk);
            hi = _value(ends[1], names, min, max, chunk);
        } else {
            lo = _value(rangePart, names, min, max, chunk);
            // `*/15` is min..max, but a bare value with a step is an
            // open-ended range: `5/15` means 5, 20, 35, 50, ...
            hi = slash >= 0 ? max : lo;
        }
        if (lo > hi) throw new Error(`range ${lo}-${hi} runs backwards in "${chunk}"`);

        for (let v = lo; v <= hi; v += step) out.add(v);
    }
    if (out.size === 0) throw new Error(`"${src}" matches nothing`);
    // `*` in the day-of-week field walks 0..7, but 7 is just another
    // spelling of Sunday. Fold it here rather than in _value() -- the
    // wildcard path never calls _value, so without this an unrestricted
    // `*` would hold 8 entries, miss the `full` check below, and make
    // every `* * * * *` look like a day-of-week-restricted expression.
    if (max === 7 && out.has(7)) out.delete(7);
    return { set: out, full: out.size === size };
}

/**
 * Parse a 5-field cron expression into field sets.
 * Throws with a human-readable reason on anything malformed.
 *
 * @param {string} expr
 * @returns {{minute:Set<number>, hour:Set<number>, dom:Set<number>,
 *            month:Set<number>, dow:Set<number>, domFull:boolean,
 *            dowFull:boolean, expr:string}}
 */
export function parseCron(expr) {
    const fields = String(expr == null ? '' : expr).trim().split(/\s+/).filter(Boolean);
    if (fields.length !== 5) {
        throw new Error(
            `expected 5 fields (min hour day-of-month month day-of-week), got ${fields.length}`
        );
    }
    const minute = _parseField(fields[0], FIELD_SPECS.minute);
    const hour = _parseField(fields[1], FIELD_SPECS.hour);
    const dom = _parseField(fields[2], FIELD_SPECS.dom);
    const month = _parseField(fields[3], FIELD_SPECS.month);
    const dow = _parseField(fields[4], FIELD_SPECS.dow);
    return {
        minute: minute.set,
        hour: hour.set,
        dom: dom.set,
        month: month.set,
        dow: dow.set,
        domFull: dom.full,
        dowFull: dow.full,
        // Normalised form: collapses " 0   3 * *   * " and `*/15` alike,
        // so a schedule that only differs in whitespace reads as identical
        // in the UI and compares equal for duplicate detection.
        expr: fields.join(' ')
    };
}

/** Non-throwing validation, for API input checks. */
export function isValidCron(expr) {
    try {
        parseCron(expr);
        return true;
    } catch (_) {
        return false;
    }
}

/** Convenience: the parse error message, or null when the expression is fine. */
export function cronError(expr) {
    try {
        parseCron(expr);
        return null;
    } catch (e) {
        return e.message;
    }
}

/**
 * Does a parsed cron fire at this instant? The day rule is the one place
 * where people reliably misread cron, so it is spelled out: when BOTH
 * day-of-month and day-of-week are restricted, the two are OR'd, not AND'd.
 * "0 0 13 * fri" therefore fires on the 13th of every month AND on every
 * Friday -- this is Vixie-cron behaviour, and it is why "0 0 1 * 1" is not
 * "the first Monday of the month" the way most operators assume.
 * When only one of them is restricted, that one alone decides.
 */
function _dayMatches(c, d) {
    const domOk = c.dom.has(d.getDate());
    const dowOk = c.dow.has(d.getDay());
    if (c.domFull && c.dowFull) return true;   // neither day field restricted
    if (c.domFull) return dowOk;               // only day-of-week restricted
    if (c.dowFull) return domOk;               // only day-of-month restricted
    return domOk || dowOk;                     // both restricted: OR, per cron
}

/**
 * First fire time strictly after `fromMs`, or null if the expression cannot
 * fire within `horizonMs`.
 *
 * Minute-by-minute brute force would be 2.6M iterations for the default
 * five-year horizon, which is fine once and terrible inside a 60s tick that
 * may hold several schedules. So this skips instead of scanning: a
 * non-matching day jumps to the next midnight, a non-matching month jumps
 * to the 1st, and a non-matching hour jumps to the top of the next hour.
 * The worst case drops to ~44k iterations, and each jump is computed from
 * the Date constructor so local-midnight and DST boundaries come out right
 * (a day is not always exactly 86400000ms, and Date.UTC would drift).
 *
 * The result is strictly greater than `fromMs`, so a schedule whose time has
 * just passed does not immediately re-fire on the same tick.
 */
export function nextRunAt(expr, fromMs = Date.now(), horizonMs = 5 * 366 * 24 * 60 * 60 * 1000) {
    const c = typeof expr === 'string' ? parseCron(expr) : expr;
    const start = Math.floor(fromMs / 60000) * 60000 + 60000;
    const limit = start + horizonMs;
    // Next whole minute at or after `ms`.
    const at = (ms) => Math.ceil(ms / 60000) * 60000;

    // Month to month, the day-of-month often repeats (Oct 31 -> Nov 1 is
    // 30->1, but Nov 1 -> Dec 1 is 1->1), so tracking only getDate() would
    // silently stop re-checking the month field and let a wrong month
    // through. Key on the full calendar date instead.
    let lastDayKey = -1;
    for (let t = start; t <= limit; t += 60000) {
        const d = new Date(t);
        const dayKey = d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
        if (dayKey !== lastDayKey) {
            lastDayKey = dayKey;
            if (!c.month.has(d.getMonth() + 1)) {
                const next = at(new Date(d.getFullYear(), d.getMonth() + 1, 1, 0, 0, 0, 0).getTime());
                if (next > limit) return null;
                t = next - 60000;
                continue;
            }
            if (!_dayMatches(c, d)) {
                const next = at(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime());
                if (next > limit) return null;
                t = next - 60000;
                continue;
            }
        }
        const h = d.getHours();
        if (!c.hour.has(h)) {
            const next = at(new Date(d.getFullYear(), d.getMonth(), d.getDate(), h + 1, 0, 0, 0).getTime());
            if (next > limit) return null;
            t = next - 60000;
            continue;
        }
        if (!c.minute.has(d.getMinutes())) continue;
        return t;
    }
    return null;
}

/**
 * Is the parsed cron due at this instant? Used to decide whether a job that
 * was missed while the process was down should run on the next tick --
 * without it, a node that was off overnight would skip the 3am run and
 * nothing would catch up.
 */
export function isDueAt(expr, ms = Date.now()) {
    const c = typeof expr === 'string' ? parseCron(expr) : expr;
    // Tolerate a tick that lands a few seconds after the boundary.
    const t = Math.floor(ms / 60000) * 60000;
    return nextRunAt(c, t - 60000, 60000) === t;
}

/** Short human description for the schedule list, e.g. "3:00 AM, every day". */
export function describeCron(expr) {
    const c = typeof expr === 'string' ? parseCron(expr) : expr;
    const everyMinute = c.minute.size === FIELD_SPECS.minute.size;
    const everyHour = c.hour.size === FIELD_SPECS.hour.size;
    const everyDay = c.domFull && c.dowFull;
    const at = (h, m) => {
        const period = h < 12 ? 'AM' : 'PM';
        const h12 = h % 12 === 0 ? 12 : h % 12;
        return `${h12}:${String(m).padStart(2, '0')} ${period}`;
    };
    const minutes = [...c.minute].sort((a, b) => a - b);
    const hours = [...c.hour].sort((a, b) => a - b);
    if (everyMinute && everyDay) return 'every minute';
    // Sub-hourly patterns read far better as a period than as a cartesian
    // product -- "every 15 minutes", not "4 time(s) a day, first at 12:00 AM".
    if (everyDay && everyHour && minutes.length > 1) {
        const step = minutes[1] - minutes[0];
        const contiguous = minutes.every((m, i) => i === 0 || m - minutes[i - 1] === step);
        if (contiguous) return `every ${step} minute${step > 1 ? 's' : ''}`;
    }
    if (everyDay && everyHour) return 'hourly';
    if (hours.length === 1 && minutes.length === 1) {
        const when = `at ${at(hours[0], minutes[0])}`;
        if (everyDay) return `${when}, every day`;
        if (c.dowFull) return `${when} on day ${[...c.dom].sort((a, b) => a - b).join(', ')} of the month`;
        if (c.domFull) return `${when}, on the selected weekdays`;
        return `${when} on day ${[...c.dom][0]}, ${['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][[...c.dow][0]]}`;
    }
    const perDay = hours.length * minutes.length;
    return `${perDay} time(s) a day, first at ${at(hours[0] ?? 0, minutes[0] ?? 0)}`;
}
