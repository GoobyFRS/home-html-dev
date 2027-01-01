/**
 * Homepage browser bundle.
 *
 * Keep the modules in dependency order so this classic script works when the
 * generated homepage is opened directly from disk with file://.
 *
 * BEGINNER'S MAP OF THIS FILE
 * ---------------------------
 * The file is five small "modules" glued together. Each one is wrapped in
 * `(function (namespace) { ... })(...)` so its variables stay private, and
 * each one publishes only what others need by attaching it to `namespace`.
 *
 *   1. collectors: downloads data (weather, stocks, Linode, space) and caches it.
 *   2. render:     turns that data into HTML elements on the page.
 *   3. clock:      keeps the big clock in the header up to date.
 *   4. schedule:   draws the calendar and handles the task checkboxes.
 *   5. main:       starts everything and re-checks for fresh data each minute.
 *
 * JavaScript syntax you will see a lot:
 *   - `const` / `let`: make a variable (`const` can't be reassigned).
 *   - `async` / `await`: wait for a slow thing (like a download) without
 *     freezing the page. An `async` function always returns a Promise.
 *   - `a?.b`: "optional chaining". Gives `undefined` instead of crashing if
 *     `a` is null or undefined.
 *   - `a ?? b`: use `b` only when `a` is null or undefined.
 *   - `{ a, b } = obj`: "destructuring". Pulls `a` and `b` out of `obj`.
 *   - `...list`: "spread". Unpacks a list into separate items.
 *   - `(x) => x + 1`: an "arrow function", a short way to write a function.
 *   - `` `Hi ${name}` ``: a "template string"; `${...}` inserts a value.
 */
/**
 * Browser-side data collectors for the homepage.
 *
 * The page is opened straight from disk (file://), so every request is a
 * cross-origin browser request and only works if the remote service sends
 * CORS headers:
 *   - Weather (api.weather.gov, Zippopotam), stocks (CNBC) and Linode: work.
 *   - RSS is pending the local FreshRSS instance (see parse_feed below).
 *
 * Every section is a plain object with `ok`, `complete`, `error`, `stale` and
 * `updated`, cached in localStorage so each service is only contacted when
 * its refresh interval has elapsed.
 */
// This is an IIFE (Immediately Invoked Function Expression): a function that
// is defined and called in one step. It keeps every variable below private to
// this module. `namespace` is the shared `window.HomeDashboard` object that
// is passed in at the very bottom of this module (see the `})(...)` line).
(function (namespace) {
// Strict mode turns silent mistakes (like typos in variable names) into errors.
"use strict";

// Give up on a download after 10 seconds (milliseconds).
const HTTP_TIMEOUT_MS = 10000;
// Refuse responses longer than this many characters, as a safety limit.
const MAX_RESPONSE_CHARS = 2000000;
// If a refresh only partly worked, try again after 5 minutes.
const RETRY_MS = 5 * 60 * 1000;
// Every localStorage key we write starts with this, so we never clash with
// other things stored by the same site.
const CACHE_PREFIX = "home-dashboard:";
// A Set is a list with no duplicates and a fast `.has()` check.
const ALLOWED_LINK_PROTOCOLS = new Set(["http:", "https:"]);

// Size of the little trend charts, in SVG units (not pixels).
const SPARKLINE_WIDTH = 120;
const SPARKLINE_HEIGHT = 32;
const SPARKLINE_PADDING = 2;

// A "regular expression": exactly five digits, nothing else.
const ZIP_PATTERN = /^\d{5}$/;
const ZIP_LOOKUP_URL = "https://api.zippopotam.us/us/";
const NWS_POINTS_URL = "https://api.weather.gov/points/";
const NWS_STATIONS_URL = "https://api.weather.gov/stations/";
const NWS_URL_PREFIX = "https://api.weather.gov/";
// How many nearby weather stations to try before giving up.
const MAX_STATIONS = 3;
// Unit conversion factors (multiply to convert).
const KMH_TO_MPH = 0.621371;
const METERS_PER_SECOND_TO_MPH = 2.23694;

const STOCK_URL = "https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol";
const LINODE_URL = "https://api.linode.com/v4/linode/instances/";
// NOAA Space Weather Prediction Center: R/S/G scales and the GOES SUVI sun
// image. Both send CORS headers. 195 angstroms shows the corona; 304 (redder)
// and 094, 131, 171, 284 also exist.
const SPACE_WEATHER_URL = "https://services.swpc.noaa.gov/products/noaa-scales.json";
const SUN_IMAGE_URL = "https://services.swpc.noaa.gov/images/animations/suvi/primary/195/latest.png";
// Keys of the forecast days in noaa-scales.json ("0" is now, "-1" is the past 24 hours).
const SPACE_FORECAST_KEYS = ["1", "2", "3"];
const YOUTUBE_URL = "https://www.googleapis.com/youtube/v3/channels";
// Written on the server by lab_status.py; relative to this page.
const LAB_STATUS_FILE = "lab-status.json";
// ipify returns {"ip": "..."}; CORS-enabled and keyless.
const PUBLIC_IP_URL = "https://api.ipify.org?format=json";
// Loose IPv4/IPv6 character check; ipify is trusted, this just guards rendering.
const IP_PATTERN = /^[0-9a-fA-F:.]{3,45}$/;

// The two time ranges shown for the server stats. Each becomes one card.
const LINODE_WINDOWS = [
    { label: "1 hour", window_ms: 60 * 60 * 1000 },
    { label: "12 hours", window_ms: 12 * 60 * 60 * 1000 },
];

// First matching rule wins: [forecast text pattern, day icon, night icon].
const WEATHER_ICON_RULES = [
    [/thunder/i, "⛈️", "⛈️"],
    [/snow|flurr|blizzard|sleet|ice|wintry/i, "🌨️", "🌨️"],
    [/rain|shower|drizzle/i, "🌧️", "🌧️"],
    [/fog|haze|smoke|mist/i, "🌫️", "🌫️"],
    [/partly/i, "⛅", "☁️"],
    [/mostly (clear|sunny)/i, "🌤️", "🌙"],
    [/cloudy|overcast/i, "☁️", "☁️"],
    [/sunny|clear/i, "☀️", "🌙"],
];
const UNKNOWN_WEATHER_ICON = "🌡️";

/**
 * Raised when a data source cannot be reached or returns bad data.
 *
 * It is just a named kind of `Error`, so code can tell "a download failed"
 * apart from "I made a typo".
 */
class CollectorError extends Error {}

// --------------------------------------------------------------------------
// Storage and HTTP helpers
// --------------------------------------------------------------------------

/**
 * Reads a saved value from localStorage, the browser's small key/value
 * store that survives page reloads. It only holds text, so values are saved
 * as JSON text and turned back into real values here.
 *
 * Read a JSON value from localStorage.
 * @param {string} key Cache key without the shared prefix.
 * @returns {*} The stored value, or null if missing or unreadable.
 */
function read_storage(key) {
    // try/catch: if anything inside `try` throws an error, jump to `catch`
    // instead of crashing the whole page.
    try {
        return JSON.parse(window.localStorage.getItem(CACHE_PREFIX + key));
    } catch {
        return null;
    }
}

/**
 * Saves a value in localStorage as JSON text.
 *
 * Write a JSON value to localStorage, ignoring quota or privacy-mode errors.
 * @param {string} key Cache key without the shared prefix.
 * @param {*} value JSON-serializable value.
 */
function write_storage(key, value) {
    try {
        window.localStorage.setItem(CACHE_PREFIX + key, JSON.stringify(value));
    } catch {
        // The cache only saves requests; losing it is harmless.
    }
}

/**
 * Shortens a URL to just its host (like `api.weather.gov`) so error
 * messages stay readable.
 *
 * Describe a URL for error messages without leaking paths or query strings.
 * @param {string} url Absolute URL.
 * @returns {string} The host.
 */
function describe_url(url) {
    return new URL(url).host;
}

/**
 * Downloads a URL and returns the response body as text.
 *
 * This is an `async` function: it returns a Promise (a placeholder for a
 * result that is not ready yet). Callers use `await` to pause until it is
 * ready, while the rest of the page keeps working.
 *
 * Fetch a URL as text with a timeout and a size limit.
 * @param {string} url Absolute URL.
 * @param {RequestInit} [options] Extra fetch options (method, headers, body).
 * @returns {Promise<string>} The response body.
 * @throws {CollectorError} On network failure, HTTP error or oversized body.
 */
async function fetch_text(url, options = {}) {
    const description = describe_url(url);
    let response;
    try {
        // `...options` copies the caller's extra settings in first; the lines
        // after it are always applied. `signal` cancels the request on timeout.
        response = await fetch(url, {
            ...options,
            cache: "no-store",
            referrerPolicy: "no-referrer",
            signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        });
    } catch (error) {
        // A blocked CORS request and an offline network look identical here.
        throw new CollectorError(`Request to ${description} failed (offline, or blocked by CORS)`);
    }
    // `response.ok` is false for HTTP errors such as 404 or 500.
    if (!response.ok) {
        throw new CollectorError(`HTTP ${response.status} from ${description}`);
    }
    const body = await response.text();
    if (body.length > MAX_RESPONSE_CHARS) {
        throw new CollectorError(`Response from ${description} is too large`);
    }
    return body;
}

/**
 * Downloads a URL and converts the JSON text into a JavaScript value.
 *
 * Fetch a URL and decode its JSON body.
 * @param {string} url Absolute URL.
 * @param {RequestInit} [options] Extra fetch options.
 * @returns {Promise<*>} The decoded JSON document.
 * @throws {CollectorError} If the request fails or the body is not JSON.
 */
async function fetch_json(url, options = {}) {
    const body = await fetch_text(url, options);
    try {
        return JSON.parse(body);
    } catch {
        throw new CollectorError(`Invalid JSON from ${describe_url(url)}`);
    }
}

/**
 * Safety check: returns the value only if it is a real, finite number.
 * APIs sometimes send null, text, or NaN where a number is expected.
 *
 * @param {*} value Any value.
 * @returns {number|null} The value if it is a finite number, else null.
 */
function as_number(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// --------------------------------------------------------------------------
// Formatting and chart helpers
// --------------------------------------------------------------------------

/**
 * Turns a timestamp into short clock text for the user's locale.
 *
 * Format a time as e.g. `7:35 PM` in the device's locale.
 * @param {number} timestamp_ms Milliseconds since the epoch.
 * @returns {string} Short clock text.
 */
function format_clock(timestamp_ms) {
    return new Date(timestamp_ms).toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
    });
}

/**
 * Turns a list of numbers into the `points` text an SVG line needs.
 * Each number becomes an `x,y` pair; x spreads evenly across the width, and
 * y is scaled so `minimum` sits at the bottom and `maximum` at the top.
 *
 * Convert numbers into SVG polyline points for a sparkline.
 * @param {number[]} values Samples in time order.
 * @param {number} minimum Value drawn at the bottom of the chart.
 * @param {number} maximum Value drawn at the top of the chart.
 * @returns {string} `"x,y x,y"` points, or "" if there is nothing to draw.
 */
function build_chart_points(values, minimum, maximum) {
    if (values.length < 2 || maximum <= minimum) {
        return "";
    }
    const drawable_height = SPARKLINE_HEIGHT - 2 * SPARKLINE_PADDING;
    // Horizontal distance between neighbouring points.
    const step = SPARKLINE_WIDTH / (values.length - 1);
    return values
        .map((value, index) => {
            // Keep the value inside the range, then convert it to 0..1.
            const clamped = Math.min(Math.max(value, minimum), maximum);
            const ratio = (clamped - minimum) / (maximum - minimum);
            // SVG's y axis points DOWN, so a bigger value needs a smaller y.
            const y_position = SPARKLINE_HEIGHT - SPARKLINE_PADDING - ratio * drawable_height;
            return `${(index * step).toFixed(1)},${y_position.toFixed(1)}`;
        })
        .join(" ");
}

/**
 * Formats a network speed using the largest sensible unit.
 *
 * @param {number} bits_per_second A bit rate.
 * @returns {string} Text such as `1.2 Mb/s`.
 */
function format_rate(bits_per_second) {
    // Largest unit first. `1e9` is scientific notation for 1,000,000,000.
    const units = [[1e9, "Gb/s"], [1e6, "Mb/s"], [1e3, "kb/s"]];
    // `for...of` loops over a list; `[threshold, unit]` destructures each pair.
    for (const [threshold, unit] of units) {
        if (bits_per_second >= threshold) {
            return `${(bits_per_second / threshold).toFixed(1)} ${unit}`;
        }
    }
    return `${bits_per_second.toFixed(0)} b/s`;
}

/**
 * Turns "when was this published" into a short age like `5m`, `3h`, `2d`.
 *
 * @param {number|null} published_ms Publication time, or null.
 * @param {number} now_ms Current time.
 * @returns {string} A short relative age such as `3h`, or "".
 */
function format_age(published_ms, now_ms) {
    if (published_ms === null) {
        return "";
    }
    const seconds = Math.max(0, Math.floor((now_ms - published_ms) / 1000));
    if (seconds < 3600) {
        return `${Math.max(1, Math.floor(seconds / 60))}m`;
    }
    if (seconds < 86400) {
        return `${Math.floor(seconds / 3600)}h`;
    }
    return `${Math.floor(seconds / 86400)}d`;
}

// --------------------------------------------------------------------------
// Weather (api.weather.gov)
// --------------------------------------------------------------------------

/**
 * Turns a ZIP code into a place name and latitude/longitude using the
 * Zippopotam service. The answer never changes, so it is saved in
 * localStorage and the network is only used the first time.
 *
 * Resolve a US ZIP code to a place name and coordinates (cached forever).
 * @param {string} zip_code Five-digit ZIP code.
 * @returns {Promise<{place: string, latitude: number, longitude: number}>}
 */
async function lookup_zip(zip_code) {
    if (!ZIP_PATTERN.test(zip_code)) {
        throw new CollectorError(`Invalid ZIP code: ${zip_code}`);
    }
    const cache_key = `zip:${zip_code}`;
    const cached = read_storage(cache_key);
    // Cache hit: skip the network entirely.
    if (cached && as_number(cached.latitude) !== null) {
        return cached;
    }

    const payload = await fetch_json(ZIP_LOOKUP_URL + zip_code);
    // `?.` means "if payload or places is missing, give undefined, don't crash".
    const place = payload?.places?.[0];
    const latitude = Number.parseFloat(place?.latitude);
    const longitude = Number.parseFloat(place?.longitude);
    if (!place || Number.isNaN(latitude) || Number.isNaN(longitude)) {
        throw new CollectorError(`ZIP code ${zip_code} not found`);
    }
    const location = {
        place: `${place["place name"]}, ${place["state abbreviation"]}`,
        latitude,
        longitude,
    };
    write_storage(cache_key, location);
    return location;
}

/**
 * Safety check: only allows URLs on api.weather.gov. We follow links found
 * inside API responses, so this stops a bad response from sending us
 * somewhere unexpected.
 *
 * @param {*} url A URL taken from an API response.
 * @returns {string} The URL, if it points at api.weather.gov.
 * @throws {CollectorError} If it points anywhere else.
 */
function require_nws_url(url) {
    if (typeof url !== "string" || !url.startsWith(NWS_URL_PREFIX)) {
        throw new CollectorError("Unexpected URL in weather.gov response");
    }
    return url;
}

/**
 * Finds the forecast URL and nearby weather stations for a ZIP code.
 *
 * Find the forecast URL and nearby observation stations for a ZIP code.
 * The grid and stations never change, so they are cached permanently.
 * @param {string} zip_code Five-digit ZIP code.
 * @returns {Promise<{place: string, forecast_url: string, station_ids: string[]}>}
 */
async function lookup_grid(zip_code) {
    const location = await lookup_zip(zip_code);
    const cache_key = `grid:${zip_code}`;
    const cached = read_storage(cache_key);
    if (cached?.forecast_url && Array.isArray(cached.station_ids)) {
        return cached;
    }

    const coordinates = `${location.latitude.toFixed(4)},${location.longitude.toFixed(4)}`;
    const point = await fetch_json(NWS_POINTS_URL + coordinates);
    const forecast_url = require_nws_url(point?.properties?.forecast);
    const stations_url = require_nws_url(point?.properties?.observationStations);

    const stations = await fetch_json(`${stations_url}?limit=${MAX_STATIONS}`);
    // Chain: take each station feature -> pull out its ID -> keep only IDs that
    // are plain letters/numbers (so they are safe to put in a URL).
    const station_ids = (stations?.features ?? [])
        .map((feature) => feature?.properties?.stationIdentifier)
        .filter((station_id) => typeof station_id === "string" && /^[A-Za-z0-9]+$/.test(station_id));
    if (station_ids.length === 0) {
        throw new CollectorError(`No weather stations near ${zip_code}`);
    }

    const grid = { place: location.place, forecast_url, station_ids };
    write_storage(cache_key, grid);
    return grid;
}

/**
 * Reads the latest measurements (temperature, humidity, wind) from the
 * closest weather station that actually has data.
 *
 * Read the latest observation from the first station that is reporting.
 * Some (often personal) stations return only empty values.
 * @param {string[]} station_ids Station identifiers, nearest first.
 * @returns {Promise<object|null>} Observation properties, or null if no
 *     station reported a temperature.
 */
async function fetch_observation(station_ids) {
    // Try stations one at a time (nearest first) and stop at the first one
    // that has a temperature.
    for (const station_id of station_ids) {
        try {
            const payload = await fetch_json(`${NWS_STATIONS_URL}${station_id}/observations/latest`);
            if (as_number(payload?.properties?.temperature?.value) !== null) {
                return payload.properties;
            }
        } catch (error) {
            console.warn(`Station ${station_id}: ${error.message}`);
        }
    }
    return null;
}

/**
 * Converts a wind speed from whatever unit the API used into miles per hour.
 *
 * @param {object|null} wind_speed A weather.gov quantity `{value, unitCode}`.
 * @returns {number|null} Speed in mph, or null if not reported.
 */
function wind_in_mph(wind_speed) {
    const value = as_number(wind_speed?.value);
    if (value === null) {
        return null;
    }
    // `condition ? a : b` is a one-line if/else: use `a` if true, else `b`.
    return String(wind_speed.unitCode).endsWith("m_s-1") ? value * METERS_PER_SECOND_TO_MPH : value * KMH_TO_MPH;
}

/**
 * Chooses an emoji by looking for keywords in the forecast text.
 * It walks through WEATHER_ICON_RULES and uses the first one that matches.
 *
 * @param {string} forecast_text A short forecast such as "Mostly Cloudy".
 * @param {boolean} is_daytime Whether the forecast period is in daytime.
 * @returns {string} An emoji matching the forecast.
 */
function pick_weather_icon(forecast_text, is_daytime) {
    // `.find` returns the first rule whose pattern matches the text.
    const rule = WEATHER_ICON_RULES.find(([pattern]) => pattern.test(forecast_text));
    if (!rule) {
        return UNKNOWN_WEATHER_ICON;
    }
    return is_daytime ? rule[1] : rule[2];
}

/**
 * Fetch current conditions and the forecast for a ZIP code from the US
 * National Weather Service (api.weather.gov).
 *
 * Temperature, humidity and wind come from the nearest reporting station;
 * the condition text and high/low come from the forecast.
 *
 *
 * `Promise.all` starts both downloads at the same time and waits for both,
 * which is faster than doing them one after another.
 *
 * @param {string} zip_code Five-digit ZIP code.
 * @returns {Promise<object>} Place, temperature, humidity, wind, condition,
 *     icon, high and low. Humidity and wind are null when not reported.
 */
async function fetch_weather(zip_code) {
    const grid = await lookup_grid(zip_code);
    const [observation, forecast] = await Promise.all([
        fetch_observation(grid.station_ids),
        fetch_json(grid.forecast_url),
    ]);

    const periods = (forecast?.properties?.periods ?? []).filter((period) => period?.temperatureUnit === "F");
    if (periods.length === 0) {
        throw new CollectorError(`No forecast for ${zip_code}`);
    }
    // Destructuring: `current_period` is the first item of `periods`.
    const [current_period] = periods;
    // Weather stations report Celsius; convert to Fahrenheit if we have it.
    const celsius = as_number(observation?.temperature?.value);
    const temperature = celsius === null ? as_number(current_period.temperature) : (celsius * 9) / 5 + 32;
    if (temperature === null) {
        throw new CollectorError(`Incomplete weather data for ${zip_code}`);
    }

    const humidity = as_number(observation?.relativeHumidity?.value);
    const wind = wind_in_mph(observation?.windSpeed);
    const high_period = periods.find((period) => period.isDaytime);
    const low_period = periods.find((period) => !period.isDaytime);
    const condition = String(current_period.shortForecast || observation?.textDescription || "Unknown");
    return {
        place: grid.place,
        temperature: Math.round(temperature),
        humidity: humidity === null ? null : Math.round(humidity),
        wind: wind === null ? null : Math.round(wind),
        condition,
        icon: pick_weather_icon(condition, current_period.isDaytime),
        high: as_number(high_period?.temperature),
        low: as_number(low_period?.temperature),
    };
}

// --------------------------------------------------------------------------
// Stocks (CNBC quote service: unofficial, keyless, CORS-enabled)
// --------------------------------------------------------------------------

/**
 * Turns one raw CNBC quote into the simple object the page displays.
 * Prices arrive as text like "1,234.50", so commas are removed before
 * converting to a number.
 *
 * @param {string} symbol Requested ticker.
 * @param {object|undefined} quote The matching CNBC quote, if any.
 * @returns {object} A stock entry; `ok` is false if the quote is unusable.
 */
function build_stock_entry(symbol, quote) {
    // `/,/g` is a regular expression matching every comma.
    const price = Number.parseFloat(String(quote?.last).replace(/,/g, ""));
    if (!quote || quote.code !== 0 || Number.isNaN(price)) {
        return { ok: false, label: symbol, error: "Symbol not found" };
    }

    const change = Number.parseFloat(String(quote.change).replace(/,/g, "")) || 0;
    const percent = String(quote.change_pct ?? "").replace(/^(?=\d)/, "+");
    return {
        ok: true,
        error: "",
        label: symbol,
        name: String(quote.name ?? symbol),
        price: String(quote.last),
        change_percent: percent || "0.00%",
        // Nested one-line if/else: up, down, or flat. The page uses this to colour it.
        direction: change > 0 ? "up" : change < 0 ? "down" : "flat",
        points: "",
    };
}

/**
 * Fetch quotes for all tickers in a single request.
 *
 * `new Map(...)` builds a lookup table (symbol -> quote) so each ticker can
 * be found directly instead of searching the list every time.
 *
 * @param {string[]} symbols Ticker symbols such as `AAPL`.
 * @returns {Promise<object>} A section with `entries`.
 */
async function collect_stocks(symbols) {
    if (symbols.length === 0) {
        return { ok: false, error: "No tickers configured", entries: [] };
    }
    // URLSearchParams builds the `?a=1&b=2` part of a URL and escapes it safely.
    const query = new URLSearchParams({
        symbols: symbols.join("|"),
        requestMethod: "itv",
        noform: "1",
        partnerId: "2",
        fund: "1",
        exthrs: "1",
        output: "json",
        events: "1",
    });
    const payload = await fetch_json(`${STOCK_URL}?${query}`);
    const quotes = payload?.FormattedQuoteResult?.FormattedQuote;
    if (!Array.isArray(quotes)) {
        throw new CollectorError("Unexpected response from CNBC");
    }

    const quotes_by_symbol = new Map(quotes.map((quote) => [String(quote?.symbol).toUpperCase(), quote]));
    const entries = symbols.map((symbol) => build_stock_entry(symbol, quotes_by_symbol.get(symbol)));
    const succeeded = entries.filter((entry) => entry.ok).length;
    return {
        ok: succeeded > 0,
        complete: succeeded === entries.length,
        error: succeeded > 0 ? "" : "No quotes available",
        entries,
    };
}

// --------------------------------------------------------------------------
// RSS / Atom (FreshRSS output plus optional public feeds)
// --------------------------------------------------------------------------

/**
 * Finds the first direct child element with a given tag name.
 * Used to read RSS/Atom feeds (XML).
 *
 * @param {Element} parent XML element.
 * @param {string} local_name Child element name without namespace prefix.
 * @returns {Element|null} The first matching direct child.
 */
function find_child(parent, local_name) {
    return Array.from(parent.children).find((child) => child.localName === local_name) ?? null;
}

/**
 * Gets the text inside a named child element, with spaces trimmed.
 *
 * @param {Element} parent XML element.
 * @param {string} local_name Child element name.
 * @returns {string} Trimmed child text, or "".
 */
function child_text(parent, local_name) {
    return find_child(parent, local_name)?.textContent.trim() ?? "";
}

/**
 * Only lets http(s) links through, so a feed can't sneak in a
 * `javascript:` link that would run code when clicked.
 *
 * @param {string} link A URL from a feed.
 * @returns {string} The URL if it is http(s), otherwise "".
 */
function safe_link(link) {
    try {
        return ALLOWED_LINK_PROTOCOLS.has(new URL(link).protocol) ? link : "";
    } catch {
        return "";
    }
}

/**
 * Pick a readable source label for one feed item.
 *
 * FreshRSS's merged output titles its channel " | FreshRSS" and gives
 * items no source, so fall back to the article's host name.
 *
 * @param {string} channel_title The feed's own title.
 * @param {string} link The item's (already safe) link, or "".
 * @returns {string} A label such as "status.linode.com".
 */
function feed_source_label(channel_title, link) {
    const cleaned = channel_title.replace(/\s*\|\s*FreshRSS\s*$/i, "").trim();
    if (cleaned) {
        return cleaned;
    }
    try {
        return new URL(link).hostname.replace(/^www\./, "");
    } catch {
        return channel_title.trim();
    }
}

/**
 * Converts a date string from a feed into a timestamp (milliseconds).
 *
 * @param {string} raw_date RFC 822 or ISO 8601 text.
 * @returns {number|null} Milliseconds since the epoch, or null.
 */
function parse_feed_date(raw_date) {
    const timestamp = Date.parse(raw_date);
    return Number.isNaN(timestamp) ? null : timestamp;
}

/**
 * Parse RSS 2.0 or Atom text into entries.
 * @param {string} xml_text Raw feed XML.
 * @returns {{title: string, link: string, source: string, published: (number|null)}[]}
 * @throws {CollectorError} If the XML is invalid.
 */
function parse_feed(xml_text) {
    // DOMParser is built into the browser and turns XML text into elements
    // we can search through.
    const document_root = new DOMParser().parseFromString(xml_text, "application/xml");
    if (document_root.getElementsByTagName("parsererror").length > 0) {
        throw new CollectorError("Feed is not valid XML");
    }

    const root = document_root.documentElement;
    // RSS feeds wrap items in <channel>; Atom feeds do not. Handle each shape.
    const channel = find_child(root, "channel");
    if (channel) {
        const channel_title = child_text(channel, "title");
        return Array.from(channel.children)
            .filter((child) => child.localName === "item")
            .map((item) => {
                const link = safe_link(child_text(item, "link"));
                return {
                    title: child_text(item, "title"),
                    link,
                    source: feed_source_label(channel_title, link),
                    published: parse_feed_date(child_text(item, "pubDate")),
                };
            });
    }

    const source = child_text(root, "title");
    return Array.from(root.children)
        .filter((child) => child.localName === "entry")
        .map((entry) => ({
            title: child_text(entry, "title"),
            link: safe_link(find_child(entry, "link")?.getAttribute("href") ?? ""),
            source,
            published: parse_feed_date(child_text(entry, "updated") || child_text(entry, "published")),
        }));
}

/**
 * Merge several feeds into one newest-first list.
 *
 * `Promise.allSettled` waits for every feed whether it succeeds or fails,
 * so one broken feed does not hide the others.
 *
 * @param {string[]} feed_urls Feed URLs (the server must send CORS headers).
 * @param {number} max_items Maximum number of entries to return.
 * @param {number} now_ms Current time, used for relative ages.
 * @returns {Promise<object>} A section with `ok`, `error` and `entries`.
 */
async function collect_rss(feed_urls, max_items, now_ms) {
    // Download all feeds at once; `results` says whether each one worked.
    const results = await Promise.allSettled(
        feed_urls.map(async (feed_url) => parse_feed(await fetch_text(feed_url))),
    );

    const entries = [];
    results.forEach((result, index) => {
        if (result.status === "fulfilled") {
            entries.push(...result.value);
        } else {
            console.warn(`RSS feed ${index + 1}: ${result.reason.message}`);
        }
    });

    // Chain: drop untitled entries -> sort newest first -> keep the first
    // `max_items` -> reshape into what the page displays.
    const items = entries
        .filter((entry) => entry.title)
        .sort((first, second) => (second.published ?? 0) - (first.published ?? 0))
        .slice(0, max_items)
        .map((entry) => ({
            title: entry.title,
            link: entry.link,
            source: entry.source,
            age: format_age(entry.published, now_ms),
        }));
    if (items.length === 0) {
        return { ok: false, error: "No feed items available", entries: [] };
    }
    return { ok: true, complete: results.every((result) => result.status === "fulfilled"), error: "", entries: items };
}

// --------------------------------------------------------------------------
// Linode
// --------------------------------------------------------------------------

/**
 * Pulls just the numbers out of Linode's `[[time, value], ...]` pairs,
 * keeping only samples newer than `since_ms`.
 *
 * @param {*} series Linode `[[timestamp_ms, value], ...]` list.
 * @param {number} since_ms Ignore samples older than this.
 * @returns {number[]} Sample values in time order.
 */
function series_values(series, since_ms) {
    if (!Array.isArray(series)) {
        return [];
    }
    return series
        .filter((sample) => Array.isArray(sample) && as_number(sample[0]) !== null && as_number(sample[1]) !== null)
        .filter((sample) => sample[0] >= since_ms)
        .map((sample) => sample[1]);
}

/**
 * Finds the most recent time in a Linode series.
 *
 * @param {*} series Linode series.
 * @returns {number} The newest timestamp in the series, or 0.
 */
function latest_timestamp(series) {
    if (!Array.isArray(series)) {
        return 0;
    }
    const timestamps = series.map((sample) => as_number(sample?.[0])).filter((stamp) => stamp !== null);
    return timestamps.length > 0 ? Math.max(...timestamps) : 0;
}

/**
 * Calculates the newest value, the average, and the highest value.
 *
 * @param {number[]} values A non-empty list of numbers.
 * @returns {{latest: number, average: number, peak: number}} Summary.
 */
function summarize(values) {
    return {
        latest: values[values.length - 1],
        average: values.reduce((total, value) => total + value, 0) / values.length,
        peak: Math.max(...values),
    };
}

/**
 * Builds one Linode card's worth of data (CPU and network) for a time
 * window such as the last hour. The strings it returns are ready to display.
 *
 * @param {string} label Window label such as "1 hour".
 * @param {number} window_ms Window length in milliseconds.
 * @param {object} stats Linode `data` object.
 * @param {{cpu: number, network: number}} [scale] Chart tops to share with
 *     another view so overlaid charts line up. Defaults to this view's peaks.
 * @returns {object} One CPU and network view, `ok: false` without samples.
 */
function build_linode_view(label, window_ms, stats, scale = null) {
    // "Now" is taken from the newest sample, not the clock, so a slightly
    // delayed Linode feed still fills the chart.
    const since_ms = latest_timestamp(stats.cpu) - window_ms;
    const cpu_values = series_values(stats.cpu, since_ms);
    const in_values = series_values(stats.netv4?.in, since_ms);
    const out_values = series_values(stats.netv4?.out, since_ms);
    if (cpu_values.length === 0 || in_values.length === 0 || out_values.length === 0) {
        return { label, ok: false };
    }

    const cpu = summarize(cpu_values);
    // `...` spreads each list into separate arguments for Math.max. The extra
    // `1` stops the chart scale from becoming zero when traffic is idle.
    const network_peak = Math.max(...in_values, ...out_values, 1);
    const cpu_scale = scale ? scale.cpu : Math.max(cpu.peak, 1);
    const network_scale = scale ? scale.network : network_peak;
    return {
        label,
        ok: true,
        cpu_scale,
        network_scale,
        cpu_points: build_chart_points(cpu_values, 0, cpu_scale),
        cpu_latest: `${cpu.latest.toFixed(1)}%`,
        cpu_average: `${cpu.average.toFixed(1)}%`,
        cpu_peak: `${cpu.peak.toFixed(1)}%`,
        in_points: build_chart_points(in_values, 0, network_scale),
        out_points: build_chart_points(out_values, 0, network_scale),
        in_latest: format_rate(in_values[in_values.length - 1]),
        out_latest: format_rate(out_values[out_values.length - 1]),
        network_peak: format_rate(network_peak),
    };
}

/**
 * Fetch 1 hour and 12 hour CPU/network views for the Linode instance.
 * @param {{linode_token: string, linode_id: string}} credentials Read-only
 *     token and numeric instance ID embedded by generate.py.
 * @returns {Promise<object>} A section with `ok`, `error` and `views`.
 */
async function collect_linode(credentials) {
    const payload = await fetch_json(`${LINODE_URL}${credentials.linode_id}/stats`, {
        headers: { Authorization: `Bearer ${credentials.linode_token}` },
    });
    if (!payload?.data || typeof payload.data !== "object") {
        throw new CollectorError("Linode returned no statistics");
    }
    // `.map` runs a function on every item and collects the results: one
    // view per time window.
    // The longest window is built first; its peaks set the chart scale for
    // every window so the overlaid lines line up.
    const longest = LINODE_WINDOWS.reduce((best, entry) => (entry.window_ms > best.window_ms ? entry : best));
    const longest_view = build_linode_view(longest.label, longest.window_ms, payload.data);
    const scale = longest_view.ok ? { cpu: longest_view.cpu_scale, network: longest_view.network_scale } : null;
    const views = LINODE_WINDOWS.map(({ label, window_ms }) =>
        window_ms === longest.window_ms ? longest_view : build_linode_view(label, window_ms, payload.data, scale),
    );
    // Monthly transfer is optional: a failure here never hides the charts.
    let transfer = null;
    try {
        const usage = await fetch_json(`${LINODE_URL}${credentials.linode_id}/transfer`, {
            headers: { Authorization: `Bearer ${credentials.linode_token}` },
        });
        const used_gb = as_number(usage?.used);
        const quota_gb = as_number(usage?.quota);
        if (used_gb !== null && quota_gb !== null && quota_gb > 0) {
            // Linode reports `used` in bytes and `quota` in GB.
            const used_gb_value = used_gb / 1e9;
            transfer = {
                used_text: `${used_gb_value.toFixed(1)} GB`,
                quota_text: `${quota_gb} GB`,
                percent: Math.min(100, (used_gb_value / quota_gb) * 100),
            };
        }
    } catch {
        transfer = null;
    }
    return { ok: true, error: "", views, transfer };
}

// --------------------------------------------------------------------------
// Section definitions and caching
// --------------------------------------------------------------------------

/**
 * Collect one weather entry per ZIP code; a failing ZIP never fails the rest.
 *
 * Each ZIP code is wrapped in try/catch so one failure is handled locally
 * and the other ZIP codes still show.
 *
 * @param {string[]} zip_codes Five-digit ZIP codes.
 * @returns {Promise<object>} A section with `entries`.
 */
async function collect_weather(zip_codes) {
    const entries = await Promise.all(
        zip_codes.map(async (zip_code) => {
            try {
                const item = await fetch_weather(zip_code);
                // Spread `item`'s fields into a new object, then add `label`.
                return { ok: true, error: "", ...item, label: item.place };
            } catch (error) {
                console.warn(`ZIP ${zip_code}: ${error.message}`);
                return { ok: false, label: `ZIP ${zip_code}`, error: error.message };
            }
        }),
    );
    const succeeded = entries.filter((entry) => entry.ok).length;
    return {
        ok: succeeded > 0,
        complete: succeeded === entries.length,
        error: succeeded > 0 ? "" : "No data available",
        entries,
    };
}

/**
 * Look up the public IP address through ipify.
 *
 * @returns {Promise<object>} A section with `ip`.
 * @throws {CollectorError} If the response has no usable address.
 */
async function collect_public_ip() {
    const payload = await fetch_json(PUBLIC_IP_URL);
    if (typeof payload?.ip !== "string" || !IP_PATTERN.test(payload.ip)) {
        throw new CollectorError("Invalid response from ipify");
    }
    return { ok: true, complete: true, error: "", ip: payload.ip };
}

/**
 * Read the service states that lab_status.py writes on the server.
 *
 * A failed read still returns every service, with no state, so the card
 * turns grey instead of keeping old (possibly wrong) green dots.
 *
 * @param {{title: string, target: string}[]} services Services from meta.yml.
 * @returns {Promise<object>} A section with `checked_at` and `services`.
 */
async function collect_lab_status(services) {
    let payload = null;
    try {
        payload = await fetch_json(new URL(LAB_STATUS_FILE, document.baseURI).href);
    } catch (error) {
        console.warn(`lab_status: ${error.message}`);
    }
    return {
        ok: true,
        complete: payload !== null,
        error: "",
        checked_at: as_number(payload?.checked_at) ?? 0,
        services: services.map(({ title, target }) => ({
            title,
            status: payload?.services?.[target]?.status ?? "grey",
            detail: payload?.services?.[target]?.detail ?? "no data",
        })),
    };
}

/**
 * Read one scale level (0-5), which NOAA sends as text or null.
 *
 * @param {object} [scale] An R, S or G entry from noaa-scales.json.
 * @returns {number|null} The level, or null if missing or invalid.
 */
function parse_scale_level(scale) {
    return /^[0-5]$/.test(scale?.Scale ?? "") ? Number(scale.Scale) : null;
}

/**
 * Read a forecast probability, which NOAA sends as text or null.
 *
 * @param {*} value A probability such as "5".
 * @returns {string} Text such as "5%", or a dash if missing.
 */
function format_probability(value) {
    return /^\d{1,3}$/.test(value ?? "") ? `${value}%` : "—";
}

/**
 * Download the NOAA space weather scales: R (radio blackouts), S (solar
 * radiation storms) and G (geomagnetic storms), each from 0 to 5.
 *
 * @returns {Promise<object>} A section with `now`, `past_day` and `forecast`.
 * @throws {CollectorError} If the response has no current scales.
 */
async function collect_space_weather() {
    const payload = await fetch_json(SPACE_WEATHER_URL);
    const read_levels = (day) => ({
        R: parse_scale_level(day?.R),
        S: parse_scale_level(day?.S),
        G: parse_scale_level(day?.G),
    });
    const now = read_levels(payload?.["0"]);
    if (Object.values(now).every((level) => level === null)) {
        throw new CollectorError("Invalid response from NOAA");
    }
    const forecast = SPACE_FORECAST_KEYS.filter((key) => payload[key]).map((key) => {
        const day = payload[key];
        return {
            date: String(day.DateStamp ?? ""),
            // NOAA forecasts R and S as probabilities, but G as a level.
            radio_minor: format_probability(day.R?.MinorProb),
            radio_major: format_probability(day.R?.MajorProb),
            radiation: format_probability(day.S?.Prob),
            geomagnetic: parse_scale_level(day.G),
        };
    });
    return { ok: true, complete: true, error: "", now, past_day: read_levels(payload["-1"]), forecast };
}

/**
 * Check when NOAA last published a sun image. Only the headers are fetched
 * here; the <img> downloads the picture itself. The publish time goes in the
 * URL, so the browser only downloads the picture again when there is a new one.
 *
 * @returns {Promise<object>} A section with `image_url` and `published`.
 * @throws {CollectorError} If NOAA is unreachable or has no image.
 */
async function collect_sun() {
    let response;
    try {
        response = await fetch(SUN_IMAGE_URL, {
            method: "HEAD",
            cache: "no-store",
            referrerPolicy: "no-referrer",
            signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        });
    } catch {
        throw new CollectorError("Request to NOAA failed (offline, or blocked by CORS)");
    }
    if (!response.ok) {
        throw new CollectorError(`HTTP ${response.status} from NOAA`);
    }
    // Date.parse gives NaN for a missing header; fall back to the current time.
    const published = as_number(Date.parse(response.headers.get("Last-Modified"))) ?? Date.now();
    return {
        ok: true,
        complete: true,
        error: "",
        image_url: `${SUN_IMAGE_URL}?t=${published}`,
        published: format_clock(published),
    };
}

/**
 * Look up a channel's subscriber count with the YouTube Data API.
 * YouTube rounds counts above 1,000 to three significant digits.
 *
 * @param {string} channel_id Channel ID (starts with UC).
 * @param {string} api_key YouTube Data API key.
 * @returns {Promise<object>} A section with `subscribers`.
 * @throws {CollectorError} If the request fails or has no count.
 */
async function collect_youtube(channel_id, api_key) {
    const query = new URLSearchParams({ part: "statistics", id: channel_id, key: api_key });
    const payload = await fetch_json(`${YOUTUBE_URL}?${query}`);
    // The API sends the count as text.
    const subscribers = payload?.items?.[0]?.statistics?.subscriberCount;
    if (!/^\d+$/.test(subscribers ?? "")) {
        throw new CollectorError("No subscriber count from YouTube");
    }
    return { ok: true, complete: true, error: "", subscribers: Number(subscribers) };
}

/**
 * List every feed to read: the FreshRSS output (with its token added, if
 * one is set) followed by any extra public feeds from meta.yml.
 *
 * @param {object} config The `dashboard-config` JSON.
 * @returns {string[]} Feed URLs ready to fetch.
 */
function build_feed_urls(config) {
    const feed_urls = [];
    if (config.freshrss_url) {
        // A leading "/" path goes through the dashboard's own Caddy proxy.
        const freshrss = new URL(config.freshrss_url, document.baseURI);
        if (config.credentials.freshrss_token) {
            freshrss.searchParams.set("token", config.credentials.freshrss_token);
        }
        feed_urls.push(freshrss.href);
    }
    return feed_urls.concat(config.rss_feeds || []);
}

/**
 * Makes a stand-in collector for a feature that is switched off, so the
 * rest of the code does not need special cases. It returns a function
 * (a "closure" that remembers `message` and `empty_key`).
 *
 * @param {string} message Explanation shown in the panel.
 * @param {string} empty_key Name of the list the renderer expects.
 * @returns {function(): Promise<object>} A collector that does no network
 *     work and reports the panel as not configured.
 */
function not_configured(message, empty_key) {
    // `[empty_key]` uses the variable's value as the property name.
    return async () => ({ ok: false, complete: true, error: message, [empty_key]: [] });
}

/**
 * Build the list of dashboard sections from the embedded page config.
 * @param {object} config The `dashboard-config` JSON.
 * @returns {{name: string, signature: *, ttl_minutes: number,
 *     collect: function(): Promise<object>}[]} Section definitions.
 */
function build_section_definitions(config) {
    const refresh = config.refresh_minutes;
    const credentials = config.credentials;
    // News/RSS card replaced by Discord; see the commented "rss" entry below.
    // const feed_urls = build_feed_urls(config);
    // Each section has: a name; a `signature` (the settings it depends on,
    // used to spot config changes); how long to cache it; and a `collect`
    // function that does the actual download.
    return [
        {
            name: "weather",
            signature: config.weather_zips,
            ttl_minutes: refresh.weather,
            collect: () => collect_weather(config.weather_zips),
        },
        {
            name: "stocks",
            signature: config.stock_symbols,
            ttl_minutes: refresh.stocks,
            collect: () => collect_stocks(config.stock_symbols),
        },
        {
            name: "public_ip",
            signature: "ipify",
            ttl_minutes: refresh.public_ip,
            collect: collect_public_ip,
        },
        {
            name: "lab_status",
            signature: config.lab_services,
            ttl_minutes: refresh.lab_status,
            collect: () => collect_lab_status(config.lab_services),
        },
        {
            name: "space_weather",
            signature: SPACE_WEATHER_URL,
            ttl_minutes: refresh.space_weather,
            collect: collect_space_weather,
        },
        {
            name: "sun",
            signature: SUN_IMAGE_URL,
            ttl_minutes: refresh.sun,
            collect: collect_sun,
        },
        {
            name: "youtube",
            // Whether a key is set (not the key itself), so adding one refetches at once.
            signature: [config.youtube_channel_id, Boolean(credentials.youtube_key)],
            ttl_minutes: refresh.youtube,
            collect: config.youtube_channel_id && credentials.youtube_key
                ? () => collect_youtube(config.youtube_channel_id, credentials.youtube_key)
                : not_configured("Not configured: set YOUTUBE_API_KEY in .env", "entries"),
        },
        // {
        //     name: "rss",
        //     // Plain URLs only, so the token is not copied into localStorage.
        //     signature: [config.freshrss_url, ...(config.rss_feeds || [])],
        //     ttl_minutes: refresh.rss,
        //     collect: feed_urls.length > 0
        //         ? () => collect_rss(feed_urls, config.rss_max_items, Date.now())
        //         : not_configured("Not configured: set rss.freshrss_url in meta.yml", "entries"),
        // },
        {
            name: "linode",
            signature: credentials.linode_id,
            ttl_minutes: refresh.linode,
            collect: config.linode_enabled
                ? () => collect_linode(credentials)
                : not_configured("Not configured: set LINODE_RO_API and LINODE_COMPUTE_ID in .env", "views"),
        },
    ];
}

/**
 * Reads a section from localStorage without any network call, so the page
 * can show old data instantly while fresh data loads. The saved
 * `signature` must match the current settings; otherwise (for example if
 * you changed ZIP codes in meta.yml) the old data is ignored.
 *
 * @param {string} name Section name.
 * @param {*} signature Config fingerprint of the section.
 * @returns {object|null} The cached section (even if expired), or null if
 *     there is none or it was built for a different configuration.
 */
function load_cached_section(name, signature) {
    const cached = read_storage(name);
    // Comparing as JSON text is an easy way to check two lists are equal.
    const same_config = cached && JSON.stringify(cached.signature) === JSON.stringify(signature);
    return same_config && cached.data ? cached.data : null;
}

/**
 * Decides whether saved data is still new enough to skip downloading.
 *
 * @param {object|null} cached Cache record.
 * @param {*} signature Current config fingerprint.
 * @param {number} ttl_ms Freshness window of a fully successful fetch.
 * @param {number} now_ms Current time.
 * @returns {boolean} True if the cache is for this config and not expired.
 */
function is_fresh(cached, signature, ttl_ms, now_ms) {
    if (!cached?.data || JSON.stringify(cached.signature) !== JSON.stringify(signature)) {
        return false;
    }
    if (!Number.isFinite(cached.fetched_at)) {
        return false;
    }
    // An incomplete section is retried soon rather than after a full interval.
    const allowed_ms = cached.data.complete ? ttl_ms : Math.min(RETRY_MS, ttl_ms);
    const age_ms = now_ms - cached.fetched_at;
    return age_ms >= 0 && age_ms < allowed_ms;
}

/**
 * Return a section from cache, refetching it only when it is due.
 *
 * If a refetch fails and older good data exists, that data is kept and
 * marked `stale`, so a flaky or slow connection does not blank the page.
 *
 *
 * Plain-language flow: (1) if cached data is fresh, return it; (2) otherwise
 * download; (3) if the download failed but we have older good data, keep
 * the old data and mark it stale; (4) save the result and return it.
 *
 * @param {{name: string, signature: *, ttl_minutes: number,
 *     collect: function(): Promise<object>}} definition Section definition.
 * @param {number} [now_ms] Current time.
 * @returns {Promise<{section: object, fetched: boolean}>} The section and
 *     whether it was just refetched (so the caller should re-render).
 */
async function refresh_section(definition, now_ms = Date.now()) {
    // Destructuring: pull four fields out of `definition` into variables.
    const { name, signature, ttl_minutes, collect } = definition;
    const cached = read_storage(name);
    if (is_fresh(cached, signature, ttl_minutes * 60 * 1000, now_ms)) {
        return { section: cached.data, fetched: false };
    }

    // `let` (not `const`) because `section` is assigned below, maybe twice.
    let section;
    try {
        section = await collect();
    } catch (error) {
        console.warn(`${name}: ${error.message}`);
        section = { ok: false, error: error.message, entries: [], views: [], metrics: [] };
    }
    // `??` fills in `complete` only if the collector did not set it.
    section.complete = section.complete ?? section.ok;
    section.stale = false;
    section.updated = format_clock(now_ms);

    const same_config = cached && JSON.stringify(cached.signature) === JSON.stringify(signature);
    if (!section.ok && same_config && cached.data?.ok) {
        console.warn(`${name}: showing stale data (${section.error})`);
        // Copy the old data and flag it as stale.
        section = { ...cached.data, stale: true, complete: false };
    }

    write_storage(name, { fetched_at: now_ms, signature, data: section });
    return { section, fetched: true };
}

// Publish only the functions other modules need; everything else stays private.
namespace.collectors = {
    build_section_definitions,
    load_cached_section,
    refresh_section,
    collect_rss,
};
// Run the function above now. `window.HomeDashboard` is the shared object all
// modules attach to; `|| {}` creates it if it does not exist yet.
})(window.HomeDashboard = window.HomeDashboard || {});


/**
 * DOM rendering for the dashboard sections.
 *
 * Content from APIs and feeds is only ever inserted with `textContent` and
 * element attributes, never as HTML, so it cannot inject markup.
 */
(function (namespace) {
"use strict";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const LINK_REL = "noopener noreferrer";
const STATUS_COLORS = new Set(["green", "yellow", "red", "grey"]);
// The server rewrites its status every minute; older than this means the
// check itself has stopped, so the dots can no longer be trusted.
const LAB_STATUS_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * Create an HTML element.
 * @param {string} tag_name Element name.
 * @param {string} [class_name] CSS classes.
 * @param {string} [text] Text content.
 * @returns {HTMLElement} The new element.
 */
function create_element(tag_name, class_name = "", text = "") {
    const element = document.createElement(tag_name);
    if (class_name) {
        element.className = class_name;
    }
    // `textContent` inserts plain text, never HTML, so API data can't inject markup.
    if (text) {
        element.textContent = text;
    }
    return element;
}

/**
 * Create an element and append children to it.
 * @param {string} tag_name Element name.
 * @param {string} class_name CSS classes.
 * @param {(Node|null)[]} children Child nodes; nulls are skipped.
 * @returns {HTMLElement} The new element.
 */
function create_parent(tag_name, class_name, children) {
    const element = create_element(tag_name, class_name);
    // `.filter(Boolean)` throws away null/empty items before appending.
    element.append(...children.filter(Boolean));
    return element;
}

/**
 * Create an SVG element.
 * @param {string} tag_name SVG element name.
 * @param {Object<string, string>} attributes Attributes to set.
 * @returns {SVGElement} The new element.
 */
function create_svg(tag_name, attributes) {
    // SVG elements need the special SVG "namespace" or the browser ignores them.
    const element = document.createElementNS(SVG_NAMESPACE, tag_name);
    Object.entries(attributes).forEach(([name, value]) => element.setAttribute(name, value));
    return element;
}

/**
 * Builds a small filled trend chart as an SVG element (SVG is a way to
 * draw shapes in HTML). Returns null when there is nothing to draw.
 *
 * @param {string} points SVG polyline points.
 * @param {string} [tone] One of accent, up, down, flat, warn.
 * @returns {SVGElement|null} A filled sparkline, or null without points.
 */
function create_sparkline(points, tone = "accent") {
    if (!points) {
        return null;
    }
    // aria-hidden hides the decorative chart from screen readers.
    const svg = create_svg("svg", {
        class: `sparkline tone-${tone}`,
        viewBox: "0 0 120 32",
        preserveAspectRatio: "none",
        "aria-hidden": "true",
        focusable: "false",
    });
    svg.append(
        // The extra corner points close the shape along the bottom edge.
        create_svg("polygon", { class: "sparkline-area", points: `${points} 120,32 0,32` }),
        create_svg("polyline", { class: "sparkline-line", points }),
    );
    return svg;
}

/**
 * Builds a small chart with two lines drawn together (used for network
 * download vs. upload).
 *
 * @param {string} first_points Points for the first line.
 * @param {string} second_points Points for the second line.
 * @returns {SVGElement|null} A two-line chart, or null without points.
 */
function create_dual_sparkline(first_points, second_points) {
    if (!first_points || !second_points) {
        return null;
    }
    const svg = create_svg("svg", {
        class: "sparkline",
        viewBox: "0 0 120 32",
        preserveAspectRatio: "none",
        "aria-hidden": "true",
        focusable: "false",
    });
    svg.append(
        create_svg("polyline", { class: "sparkline-line tone-accent", points: first_points }),
        create_svg("polyline", { class: "sparkline-line tone-warn", points: second_points }),
    );
    return svg;
}

/**
 * Builds the small "stale since ..." label shown when the newest download
 * failed and old data is being shown instead.
 *
 * @param {object} section A section with `stale` and `updated`.
 * @returns {HTMLElement|null} A "stale since" badge, or null.
 */
function create_stale_badge(section) {
    if (!section.stale) {
        return null;
    }
    const badge = create_element("span", "badge", `stale since ${section.updated}`);
    badge.title = "Showing the last good data";
    return badge;
}

/**
 * Builds the top row of a card: a title plus an optional stale badge.
 *
 * @param {string} title Card title.
 * @param {object|null} [section] Section used for the stale badge.
 * @returns {HTMLElement} A card header.
 */
function create_card_header(title, section = null, title_id = "") {
    const heading = create_element("h2", "card-title", title);
    if (title_id) {
        heading.id = title_id;
    }
    return create_parent("header", "card-header", [
        heading,
        section ? create_stale_badge(section) : null,
    ]);
}

/**
 * Builds a dimmed paragraph used for status text like "unavailable".
 *
 * @param {string} text Message text.
 * @returns {HTMLElement} A muted paragraph.
 */
function create_message(text) {
    return create_element("p", "muted", text);
}

// --------------------------------------------------------------------------
// Sections
// --------------------------------------------------------------------------

/**
 * Builds the HTML card for one ZIP code's weather.
 *
 * @param {object} place A weather entry.
 * @param {object} section The weather section.
 * @returns {HTMLElement} A weather card.
 */
function create_weather_card(place, section) {
    if (!place.ok) {
        return create_parent("article", "card weather-card", [
            create_card_header(place.label),
            create_message("Weather unavailable."),
        ]);
    }

    // Each stat is a [label, value] pair; "—" is shown when a value is missing.
    const stat_items = [
        ["Humidity", place.humidity === null ? "—" : `${place.humidity}%`],
        ["Wind", place.wind === null ? "—" : `${place.wind} mph`],
    ];
    if (place.high !== null && place.low !== null) {
        stat_items.push(["H / L", `${place.high}° / ${place.low}°`]);
    }
    const stats = create_parent(
        "ul",
        "weather-stats",
        stat_items.map(([label, value]) => {
            const item = create_element("li");
            item.append(create_element("span", "", label), ` ${value}`);
            return item;
        }),
    );
    const icon = create_element("span", "weather-icon", place.icon);
    icon.setAttribute("aria-hidden", "true");

    return create_parent("article", "card weather-card", [
        create_card_header(place.label, section),
        create_parent("div", "weather-main", [
            icon,
            create_parent("div", "", [
                create_element("p", "weather-temp", `${place.temperature}°F`),
                create_element("p", "weather-condition", place.condition),
            ]),
            stats,
        ]),
    ]);
}

/**
 * Draws all the weather cards into their container.
 * `replaceChildren` swaps out everything inside the container at once.
 *
 * @param {HTMLElement} container The weather container.
 * @param {object} section The weather section.
 */
function render_weather(container, section) {
    if (section.entries.length === 0) {
        container.replaceChildren(
            create_parent("article", "card weather-card", [
                create_card_header("Weather"),
                create_message(section.error || "Add ZIP codes under weather in meta.yml."),
            ]),
        );
        return;
    }
    // One card per ZIP code.
    container.replaceChildren(...section.entries.map((place) => create_weather_card(place, section)));
}

/**
 * Draws the Markets card: one row per ticker.
 *
 * @param {HTMLElement} container The stocks container.
 * @param {object} section The stocks section.
 */
function render_stocks(container, section) {
    const card = create_parent("section", "card stocks-card", [
        create_card_header("Markets", section, "markets-title"),
    ]);
    card.setAttribute("aria-labelledby", "markets-title");
    if (section.entries.length === 0) {
        card.append(create_message("Add tickers under fin_stock in meta.yml."));
        container.replaceChildren(card);
        container.setAttribute("aria-busy", "false");
        return;
    }

    // Build one <li> row per ticker.
    const rows = section.entries.map((quote) => {
        const symbol = create_element("span", "stock-symbol", quote.label);
        if (!quote.ok) {
            return create_parent("li", "stock", [
                create_parent("div", "stock-name", [symbol]),
                create_message("unavailable"),
            ]);
        }
        return create_parent("li", "stock", [
            create_parent("div", "stock-name", [symbol, create_element("span", "stock-company", quote.name)]),
            create_sparkline(quote.points, quote.direction),
            create_parent("div", "stock-price", [
                create_element("span", "stock-last", quote.price),
                create_element("span", `stock-change tone-${quote.direction}`, quote.change_percent),
            ]),
        ]);
    });
    card.append(create_parent("ul", "stock-list", rows));
    container.replaceChildren(card);
    container.setAttribute("aria-busy", "false");
}

/**
 * Draws the News card. Links open in a new tab, and `rel` stops the new
 * page from getting access to this one.
 *
 * @param {HTMLElement} container The RSS container.
 * @param {object} section The RSS section.
 */
function render_rss(container, section) {
    const card = create_parent("section", "card rss-card", [
        create_card_header("News", section, "news-title"),
    ]);
    card.setAttribute("aria-labelledby", "news-title");
    if (!section.ok) {
        card.append(create_message(section.error));
        container.replaceChildren(card);
        container.setAttribute("aria-busy", "false");
        return;
    }

    const items = section.entries.map((entry) => {
        let title;
        if (entry.link) {
            title = create_element("a", "rss-title", entry.title);
            title.href = entry.link;
            title.target = "_blank";
            title.rel = LINK_REL;
            title.append(create_element("span", "visually-hidden", " (opens in a new tab)"));
        } else {
            title = create_element("span", "rss-title", entry.title);
        }
        const meta_text = entry.age ? `${entry.source} · ${entry.age}` : entry.source;
        return create_parent("li", "rss-item", [title, create_element("p", "rss-meta", meta_text)]);
    });
    card.append(create_parent("ul", "rss-list", items));
    container.replaceChildren(card);
    container.setAttribute("aria-busy", "false");
}

/**
 * Builds the card for one Linode time window (CPU and network).
 *
 * @param {object} view One Linode time-window view.
 * @param {object} section The Linode section.
 * @returns {HTMLElement} A card for the view.
 */
function create_linode_card(view, section) {
    const card = create_parent("article", "card stats-card", [
        create_card_header(`Nextcloud · Linode · ${view.label}`, section),
    ]);
    if (!view.ok) {
        card.append(create_message("No data for this period."));
        return card;
    }

    const network_value = create_parent("span", "metric-value", [
        create_element("span", "legend tone-accent", `↓ ${view.in_latest}`),
        create_element("span", "legend tone-warn", `↑ ${view.out_latest}`),
    ]);
    card.append(
        create_parent("ul", "metric-list", [
            create_parent("li", "metric", [
                create_element("span", "metric-label", "CPU"),
                create_element("span", "metric-value", view.cpu_latest),
                create_sparkline(view.cpu_points),
                create_element("span", "metric-detail", `avg ${view.cpu_average} · peak ${view.cpu_peak}`),
            ]),
            create_parent("li", "metric", [
                create_element("span", "metric-label", "Network"),
                network_value,
                create_dual_sparkline(view.in_points, view.out_points),
                create_element("span", "metric-detail", `peak ${view.network_peak}`),
            ]),
        ]),
    );
    return card;
}

/**
 * Builds one chart that draws every time window on top of each other:
 * the longest window as a dim filled backdrop, shorter ones as brighter lines.
 *
 * @param {Array<{points: string, tone: string}>} layers Back-to-front layers.
 * @returns {SVGElement|null} The overlay chart, or null without points.
 */
function create_overlay_chart(layers) {
    const drawable = layers.filter((layer) => layer.points);
    if (drawable.length === 0) {
        return null;
    }
    const svg = create_svg("svg", {
        class: "sparkline overlay-chart",
        viewBox: "0 0 120 32",
        preserveAspectRatio: "none",
        "aria-hidden": "true",
        focusable: "false",
    });
    drawable.forEach((layer) => {
        svg.append(
            create_svg("polygon", {
                class: `sparkline-area ${layer.tone}`,
                points: `${layer.points} 120,32 0,32`,
            }),
            create_svg("polyline", { class: `sparkline-line ${layer.tone}`, points: layer.points }),
        );
    });
    return svg;
}

/**
 * Builds the single Linode card with all time windows overlaid.
 * Longest window = pink/purple backdrop, shortest = cyan line on top.
 *
 * @param {object[]} views Time-window views from the collector.
 * @param {object} section The Linode section.
 * @returns {HTMLElement} One combined card.
 */
function create_linode_overlay_card(views, section) {
    const transfer = section.transfer || null;
    const card = create_parent("article", "card stats-card stats-card-wide linode-neon", [
        create_card_header("Nextcloud · Linode", section),
    ]);
    // Views follow LINODE_WINDOWS order: [short, long]. Draw long first.
    const good_views = views.filter((view) => view.ok);
    if (good_views.length === 0) {
        card.append(create_message("No data for this period."));
        return card;
    }
    const short_view = good_views[0];
    const long_view = good_views[good_views.length - 1];
    const layer_tones = ["neon-long", "neon-short"];
    const ordered = good_views.length > 1 ? [long_view, short_view] : [short_view];
    const tone_for = (index) => (ordered.length > 1 ? layer_tones[index] : "neon-short");

    const legend = create_parent(
        "span",
        "neon-key",
        ordered.map((view, index) => create_element("span", `legend ${tone_for(index)}`, view.label)),
    );
    const network_value = create_parent("span", "metric-value", [
        create_element("span", "legend neon-in", `↓ ${short_view.in_latest}`),
        create_element("span", "legend neon-out", `↑ ${short_view.out_latest}`),
    ]);
    card.append(
        legend,
        create_parent("ul", "metric-list", [
            create_parent("li", "metric", [
                create_element("span", "metric-label", "CPU"),
                create_element("span", "metric-value", short_view.cpu_latest),
                create_overlay_chart(ordered.map((view, index) => ({ points: view.cpu_points, tone: tone_for(index) }))),
                create_element("span", "metric-detail", `avg ${long_view.cpu_average} · peak ${long_view.cpu_peak}`),
            ]),
            create_parent("li", "metric", [
                create_element("span", "metric-label", "Network"),
                network_value,
                create_overlay_chart(
                    ordered.flatMap((view, index) => [
                        { points: view.in_points, tone: index === ordered.length - 1 ? "neon-in" : "neon-in-dim" },
                        { points: view.out_points, tone: index === ordered.length - 1 ? "neon-out" : "neon-out-dim" },
                    ]),
                ),
                create_element("span", "metric-detail", `peak ${long_view.network_peak}`),
            ]),
        ]),
    );
    if (transfer) {
        const bar_fill = create_element("span", "transfer-fill");
        bar_fill.style.width = `${transfer.percent.toFixed(1)}%`;
        card.append(
            create_parent("div", "transfer", [
                create_element("span", "metric-label", "Transfer"),
                create_element("span", "metric-value", `${transfer.used_text} / ${transfer.quota_text}`),
                create_parent("span", "transfer-bar", [bar_fill]),
            ]),
        );
    }
    return card;
}

/**
 * Draws the server stats cards, or one error card if the data failed.
 *
 * @param {HTMLElement} container The Linode container.
 * @param {object} section The Linode section.
 */
function render_linode(container, section) {
    if (!section.ok) {
        const card = create_parent("article", "card stats-card stats-card-wide", [
            create_card_header("Nextcloud · Linode"),
            create_message(section.error),
        ]);
        container.replaceChildren(card);
        container.setAttribute("aria-busy", "false");
        return;
    }
    // Old two-card layout kept for reference:
    // container.replaceChildren(...section.views.map((view) => create_linode_card(view, section)));
    container.replaceChildren(create_linode_overlay_card(section.views, section));
    container.setAttribute("aria-busy", "false");
}

/**
 * Shows the public IP in the header.
 *
 * @param {HTMLElement} container The header IP element.
 * @param {object} section The public IP section.
 */
function render_public_ip(container, section) {
    container.textContent = section.ok ? section.ip : "IP unavailable";
    container.classList.toggle("is-stale", Boolean(section.stale));
}

/**
 * Draws the Lab Status strip in the header: one colored dot per service.
 *
 * @param {HTMLElement} container The lab status container.
 * @param {object} section The lab status section.
 */
function render_lab_status(container, section) {
    const title = create_element("h2", "card-title", "Lab Status");
    if (section.services.length === 0) {
        container.replaceChildren(title, create_message("Add services under lab_status in meta.yml."));
        return;
    }

    const is_current = Date.now() - section.checked_at < LAB_STATUS_MAX_AGE_MS;
    const rows = section.services.map((service) => {
        const color = is_current && STATUS_COLORS.has(service.status) ? service.status : "grey";
        const dot = create_element("span", `status-dot status-${color}`);
        dot.setAttribute("aria-hidden", "true");
        return create_parent("li", "lab-service", [
            dot,
            create_element("span", "lab-name", service.title),
            create_element("span", "lab-detail", is_current ? service.detail : "no data"),
        ]);
    });
    container.replaceChildren(title, create_parent("ul", "lab-list", rows));
}

/**
 * Builds a table cell showing one scale level, such as "G1", colored by level.
 *
 * @param {string} letter Scale letter: R, S or G.
 * @param {number|null} level Level from 0 to 5, or null if unknown.
 * @returns {HTMLElement} A table cell.
 */
function create_scale_cell(letter, level) {
    const text = level === null ? "—" : `${letter}${level}`;
    return create_parent("td", "", [
        create_element("span", level === null ? "muted" : `scale-level scale-${level}`, text),
    ]);
}

/**
 * Builds one row of the space weather table.
 *
 * @param {string} label Row heading.
 * @param {HTMLElement[]} cells Table cells.
 * @param {string} [class_name] CSS classes.
 * @returns {HTMLElement} A table row.
 */
function create_scale_row(label, cells, class_name = "") {
    const heading = create_element("th", "", label);
    heading.scope = "row";
    return create_parent("tr", class_name, [heading, ...cells]);
}

/**
 * Draws the NOAA space weather scales: now, past 24 hours and forecast.
 *
 * @param {HTMLElement} container The space weather container.
 * @param {object} section The space weather section.
 */
function render_space_weather(container, section) {
    const card = create_parent("section", "card space-card", [
        create_card_header("Space Weather", section, "space-weather-title"),
    ]);
    card.setAttribute("aria-labelledby", "space-weather-title");
    container.replaceChildren(card);
    if (!section.ok) {
        card.append(create_message("Space weather unavailable."));
        return;
    }

    const headings = ["", "Radio", "Radiation", "Geomagnetic"].map((text) => {
        const heading = create_element(text ? "th" : "td", "", text);
        if (text) {
            heading.scope = "col";
        }
        return heading;
    });
    const level_cells = (levels) => ["R", "S", "G"].map((letter) => create_scale_cell(letter, levels[letter]));
    const forecast_rows = section.forecast.map((day) => {
        // Forecast days are UTC dates, so format them in UTC too.
        const date = new Date(`${day.date}T00:00:00Z`);
        const label = Number.isNaN(date.getTime())
            ? "—"
            : date.toLocaleDateString([], { weekday: "short", timeZone: "UTC" });
        return create_scale_row(label, [
            create_element("td", "", `R1–2 ${day.radio_minor} · R3+ ${day.radio_major}`),
            create_element("td", "", `S1+ ${day.radiation}`),
            create_scale_cell("G", day.geomagnetic),
        ]);
    });
    card.append(
        create_parent("table", "scale-table", [
            create_parent("thead", "", [create_parent("tr", "", headings)]),
            create_parent("tbody", "", [
                create_scale_row("Now", level_cells(section.now), "scale-now"),
                create_scale_row("24h max", level_cells(section.past_day)),
                ...forecast_rows,
            ]),
        ]),
    );
}

/**
 * Draws the latest NOAA image of the sun.
 *
 * @param {HTMLElement} container The sun container.
 * @param {object} section The sun section.
 */
function render_sun(container, section) {
    const header = create_card_header("Sun", section, "sun-title");
    const card = create_parent("section", "card sun-card", [header]);
    card.setAttribute("aria-labelledby", "sun-title");
    container.replaceChildren(card);
    if (!section.ok) {
        card.append(create_message("Sun image unavailable."));
        return;
    }

    const image = create_element("img", "sun-image");
    image.alt = "Latest GOES SUVI image of the sun's corona";
    image.referrerPolicy = "no-referrer";
    image.addEventListener("error", () => image.replaceWith(create_message("Sun image unavailable.")));
    image.src = section.image_url;
    header.append(create_element("span", "sun-time", `NOAA GOES · ${section.published}`));
    card.append(image);
}

/**
 * Shows the YouTube subscriber count in the header, or hides it if unknown.
 *
 * @param {HTMLElement} container The header link.
 * @param {object} section The YouTube section.
 */
function render_youtube(container, section) {
    container.hidden = !section.ok;
    container.classList.toggle("is-stale", Boolean(section.stale));
    if (section.ok) {
        container.replaceChildren(
            create_element("span", "hero-youtube-label", "YouTube"),
            ` ${section.subscribers.toLocaleString()} ${section.subscribers === 1 ? "subscriber" : "subscribers"}`,
            create_element("span", "visually-hidden", " (opens in a new tab)"),
        );
    }
}

namespace.render = {
    RENDERERS: {
        public_ip: render_public_ip,
        lab_status: render_lab_status,
        space_weather: render_space_weather,
        sun: render_sun,
        youtube: render_youtube,
        weather: render_weather,
        stocks: render_stocks,
        rss: render_rss,
        linode: render_linode,
    },
};
// Run the function above now. `window.HomeDashboard` is the shared object all
// modules attach to; `|| {}` creates it if it does not exist yet.
})(window.HomeDashboard = window.HomeDashboard || {});


/**
 * Clock in the page header. Updates once a minute, aligned to the minute
 * boundary, so an idle display does almost no work.
 */
(function (namespace) {
"use strict";

const MINUTE_MS = 60 * 1000;

/**
 * Show the weekday, time and date in the hero section.
 * @param {Date} moment The time to display.
 */
function render_clock(moment) {
    const time_element = document.getElementById("clock-time");
    const weekday_element = document.getElementById("clock-weekday");
    const date_element = document.getElementById("clock-date");
    if (!time_element || !weekday_element || !date_element) {
        return;
    }

    time_element.textContent = moment.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    time_element.dateTime = moment.toISOString();
    weekday_element.textContent = moment.toLocaleDateString([], { weekday: "long" });
    date_element.textContent = moment.toLocaleDateString([], {
        month: "long",
        day: "numeric",
        year: "numeric",
    });
}

/**
 * Call a function now and then at the start of every minute.
 * @param {function(Date): void} on_tick Called with the current time.
 */
function start_minute_ticker(on_tick) {
    const tick = () => {
        on_tick(new Date());
        // Schedule the next tick for the start of the next minute: the time left
        // in this minute is 60,000 ms minus the ms already elapsed in it.
        window.setTimeout(tick, MINUTE_MS - (Date.now() % MINUTE_MS));
    };
    tick();
}

namespace.clock = { render_clock, start_minute_ticker };
// Run the function above now. `window.HomeDashboard` is the shared object all
// modules attach to; `|| {}` creates it if it does not exist yet.
})(window.HomeDashboard = window.HomeDashboard || {});


/**
 * Header links menu. It is a native <details> element, so it opens and
 * closes on its own; this only closes it on an outside click or Escape.
 */
(function () {
"use strict";

/**
 * Wire up closing behavior for the links menu, if the page has one.
 */
function start_links_menu() {
    const menu = document.getElementById("hero-links");
    if (!menu) {
        return;
    }
    document.addEventListener("click", (event) => {
        if (menu.open && !menu.contains(event.target)) {
            menu.open = false;
        }
    });
    document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && menu.open) {
            menu.open = false;
            menu.querySelector("summary")?.focus();
        }
    });
}

start_links_menu();
})();


/**
 * Calendar and task list. Both run entirely in the browser; task check
 * state is kept in localStorage on each device.
 */
(function (namespace) {
"use strict";

const TASK_STORAGE_PREFIX = "home-dashboard:task:";
const WEEKDAYS_IN_WEEK = 7;
const MAX_CALENDAR_CELLS = 42;

/**
 * Formats a date as `YYYY-MM-DD` using the local time zone.
 * That format sorts correctly as plain text, so `"2026-12-24" < "2026-12-30"`
 * works for comparing dates.
 *
 * @param {Date} moment Any date.
 * @returns {string} The local date as `YYYY-MM-DD`.
 */
function to_iso_date(moment) {
    const month = String(moment.getMonth() + 1).padStart(2, "0");
    const day = String(moment.getDate()).padStart(2, "0");
    return `${moment.getFullYear()}-${month}-${day}`;
}

/**
 * Collects the due dates of tasks that are not checked off yet, so the
 * calendar can highlight those days.
 * @returns {Set<string>} ISO due dates of tasks that are not checked.
 */
function read_open_due_dates() {
    const due_dates = new Set();
    document.querySelectorAll(".task").forEach((task) => {
        const checkbox = task.querySelector(".task-checkbox");
        const due = task.querySelector("[data-due]");
        if (due && checkbox && !checkbox.checked) {
            due_dates.add(due.dataset.due);
        }
    });
    return due_dates;
}

/**
 * Build one calendar cell.
 * @param {Date} day The day shown.
 * @param {number} visible_month Month (0-11) being displayed.
 * @param {string} today_iso Today as `YYYY-MM-DD`.
 * @param {Set<string>} due_dates Dates with open tasks.
 * @returns {HTMLElement} The cell.
 */
function create_day_cell(day, visible_month, today_iso, due_dates) {
    const cell = document.createElement("div");
    const day_iso = to_iso_date(day);
    const day_label = day.toLocaleDateString([], {
        weekday: "long",
        month: "long",
        day: "numeric",
        year: "numeric",
    });
    cell.className = "calendar-day";
    cell.textContent = String(day.getDate());
    cell.setAttribute("role", "cell");
    cell.setAttribute("aria-label", day_label);
    if (day.getMonth() !== visible_month) {
        cell.classList.add("is-outside");
    }
    if (day_iso === today_iso) {
        cell.classList.add("is-today");
        cell.setAttribute("aria-current", "date");
    }
    if (due_dates.has(day_iso)) {
        cell.classList.add("has-task");
        cell.setAttribute("aria-label", `${day_label}, task due`);
    }
    return cell;
}

/**
 * Draw a month into the calendar card.
 * @param {number} year Full year.
 * @param {number} month Month index (0-11).
 */
function render_calendar(year, month) {
    const grid = document.getElementById("calendar-grid");
    const title = document.getElementById("calendar-title");
    if (!grid || !title) {
        return;
    }

    const first_of_month = new Date(year, month, 1);
    title.textContent = first_of_month.toLocaleDateString([], { month: "long", year: "numeric" });

    // The grid starts on the Sunday on or before the 1st. `getDay()` is 0 for
    // Sunday, so subtracting it moves back to that Sunday. Day 0 or negative
    // values are valid: JavaScript rolls them into the previous month.
    const first_cell = new Date(year, month, 1 - first_of_month.getDay());
    const today_iso = to_iso_date(new Date());
    const due_dates = read_open_due_dates();

    const header_cells = [];
    for (let weekday = 0; weekday < WEEKDAYS_IN_WEEK; weekday += 1) {
        // Jan 1, 2023 was a Sunday, so this walks Sunday..Saturday just to get
        // localized weekday names.
        const weekday_date = new Date(2023, 0, 1 + weekday);
        const header = document.createElement("div");
        header.className = "calendar-weekday";
        header.textContent = weekday_date.toLocaleDateString([], { weekday: "narrow" });
        header.setAttribute("role", "columnheader");
        header.setAttribute("aria-label", weekday_date.toLocaleDateString([], { weekday: "long" }));
        header_cells.push(header);
    }
    const header_row = document.createElement("div");
    header_row.className = "calendar-row";
    header_row.append(...header_cells);
    header_row.setAttribute("role", "row");
    const rows = [header_row];
    // Walk through all 42 cells (6 weeks x 7 days). `%` is the remainder, so a
    // new row only starts when `offset` is a multiple of 7.
    for (let offset = 0; offset < MAX_CALENDAR_CELLS; offset += 1) {
        if (offset % WEEKDAYS_IN_WEEK !== 0) {
            continue;
        }
        const row = document.createElement("div");
        row.className = "calendar-row";
        row.setAttribute("role", "row");
        for (let column = 0; column < WEEKDAYS_IN_WEEK; column += 1) {
            const day_offset = offset + column;
            const day = new Date(
                first_cell.getFullYear(),
                first_cell.getMonth(),
                first_cell.getDate() + day_offset,
            );
            row.append(create_day_cell(day, month, today_iso, due_dates));
        }
        rows.push(row);
    }
    grid.replaceChildren(...rows);
}

/**
 * Restores saved checkbox states and marks overdue tasks.
 */
function apply_task_state() {
    const today_iso = to_iso_date(new Date());
    document.querySelectorAll(".task").forEach((task) => {
        const checkbox = task.querySelector(".task-checkbox");
        if (!checkbox) {
            return;
        }
        const saved = window.localStorage.getItem(TASK_STORAGE_PREFIX + checkbox.dataset.taskKey);
        if (saved !== null) {
            checkbox.checked = saved === "done";
        }
        const due = task.querySelector("[data-due]");
        if (due) {
            const is_overdue = !checkbox.checked && due.dataset.due < today_iso;
            due.classList.toggle("is-overdue", is_overdue);
            due.setAttribute(
                "aria-label",
                `Due ${due.dataset.dueLabel || due.dataset.due}${is_overdue ? ", overdue" : ""}`,
            );
        }
    });
}

/**
 * Wire up the calendar, month navigation and task checkboxes.
 * @returns {function(): void} A function that redraws everything for the
 *     current date; call it when the day changes.
 */
function start_schedule() {
    // The month currently on screen. Arrow functions below share this object
    // (a closure), so they all see the same up-to-date values.
    const visible = { year: 0, month: 0 };

    const show_current_month = () => {
        const now = new Date();
        visible.year = now.getFullYear();
        visible.month = now.getMonth();
    };
    const redraw = () => {
        apply_task_state();
        render_calendar(visible.year, visible.month);
    };
    // `delta` is -1 for previous month, +1 for next. `new Date` handles
    // wrapping past December or before January for us.
    const shift_month = (delta) => {
        const shifted = new Date(visible.year, visible.month + delta, 1);
        visible.year = shifted.getFullYear();
        visible.month = shifted.getMonth();
        redraw();
    };

    // `addEventListener` runs our function whenever the user clicks. The `?.`
    // quietly skips it if the button doesn't exist on this page.
    document.getElementById("calendar-previous")?.addEventListener("click", () => shift_month(-1));
    document.getElementById("calendar-next")?.addEventListener("click", () => shift_month(1));
    document.getElementById("calendar-today")?.addEventListener("click", () => {
        show_current_month();
        redraw();
    });
    document.querySelectorAll(".task-checkbox").forEach((checkbox) => {
        checkbox.addEventListener("change", () => {
            try {
                window.localStorage.setItem(
                    TASK_STORAGE_PREFIX + checkbox.dataset.taskKey,
                    checkbox.checked ? "done" : "open",
                );
            } catch {
                // Check state simply will not persist without storage.
            }
            redraw();
        });
    });

    show_current_month();
    redraw();
    return () => {
        show_current_month();
        redraw();
    };
}

namespace.schedule = { start_schedule };
// Run the function above now. `window.HomeDashboard` is the shared object all
// modules attach to; `|| {}` creates it if it does not exist yet.
})(window.HomeDashboard = window.HomeDashboard || {});


/**
 * Homepage entry point (loaded as an ES module).
 *
 * Paints cached data immediately, then once a minute checks which sections
 * are due for a refresh. Each section has its own interval (see
 * `refresh_minutes` in meta.yml), so on a slow connection the browser only
 * downloads what is actually stale.
 *
 * Loaded as part of the single bundled classic script so the page
 * works when opened straight from disk, where browsers block ES modules.
 */
(function (namespace) {
"use strict";

// Pull in what the other modules published (they were defined above, so they
// already exist by the time this module runs).
const { start_minute_ticker, render_clock } = namespace.clock;
const { start_schedule } = namespace.schedule;
const { build_section_definitions, load_cached_section, refresh_section } = namespace.collectors;
const { RENDERERS } = namespace.render;

// Which page element (by its `id` in the HTML) each section is drawn into.
const CONTAINER_IDS = {
    weather: "weather",
    stocks: "stocks",
    linode: "linode",
    rss: "rss",
    public_ip: "public-ip",
    lab_status: "lab-status",
    space_weather: "space-weather",
    sun: "sun",
    youtube: "youtube",
};

/**
 * Reads the settings that generate.py embedded in the page as a
 * `<script type="application/json">` block. Returns null if it is broken.
 *
 * @returns {object|null} The config embedded by generate.py, or null.
 */
function read_config() {
    const config_element = document.getElementById("dashboard-config");
    try {
        return JSON.parse(config_element.textContent);
    } catch {
        return null;
    }
}

/**
 * Draw a section into its container.
 * @param {string} name Section name.
 * @param {object} section Section data.
 */
function show_section(name, section) {
    const container = document.getElementById(CONTAINER_IDS[name]);
    if (container) {
        RENDERERS[name](container, section);
        container.setAttribute("aria-busy", "false");
    }
}

/**
 * Checks every section and downloads the ones that are due. Sections
 * refresh in parallel, and `in_flight` stops a slow download from being
 * started twice.
 *
 * Refresh every due section, skipping any whose request is still running.
 * @param {object[]} definitions Section definitions.
 * @param {Set<string>} in_flight Names of sections currently refreshing.
 * @returns {Promise<void>}
 */
async function refresh_due_sections(definitions, in_flight) {
    await Promise.all(
        definitions.map(async (definition) => {
            if (in_flight.has(definition.name)) {
                return;
            }
            in_flight.add(definition.name);
            try {
                const { section, fetched } = await refresh_section(definition);
                if (fetched) {
                    show_section(definition.name, section);
                }
            } finally {
                in_flight.delete(definition.name);
            }
        }),
    );
}

/**
 * Starts the dashboard: draw cached data, then begin the once-a-minute
 * check that keeps everything current.
 */
function start_dashboard() {
    // 1. Calendar and tasks need no network, so start them first.
    const redraw_schedule = start_schedule();
    const config = read_config();
    const definitions = config ? build_section_definitions(config) : [];

    // 2. Show whatever is saved from last time, so the page isn't empty.
    definitions.forEach((definition) => {
        const cached = load_cached_section(definition.name, definition.signature);
        if (cached) {
            show_section(definition.name, cached);
        }
    });

    // 3. Every minute: update the clock, redraw the calendar if the date
    // rolled over (e.g. at midnight), and refresh any sections that are due.
    const in_flight = new Set();
    let displayed_day = new Date().toDateString();
    start_minute_ticker((moment) => {
        render_clock(moment);
        if (moment.toDateString() !== displayed_day) {
            displayed_day = moment.toDateString();
            redraw_schedule();
        }
        refresh_due_sections(definitions, in_flight);
    });
}

// Run everything once the script loads.
start_dashboard();
// Run the function above now. `window.HomeDashboard` is the shared object all
// modules attach to; `|| {}` creates it if it does not exist yet.
})(window.HomeDashboard = window.HomeDashboard || {});