import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import { Problem } from "./http.js";
import { industrySkills, skillScope } from "./industry-skills.js";
import { esiHeaders, identityJson } from "./esi-request.js";
import { saveProfile } from "./producers.js";

const keys = createRemoteJWKSet(new URL("https://login.eveonline.com/oauth/jwks"));
const login = "https://login.eveonline.com/v2/oauth/";
const sessionSeconds = 8 * 3600;
const now = () => Math.floor(Date.now() / 1000);
const secret = () => crypto.randomUUID() + crypto.randomUUID();

function cookie(request, name) {
    const pair = request.headers.get("Cookie")?.split(/;\s*/).find(part => part.startsWith(name + "="));
    return pair?.slice(name.length + 1);
}

function setCookie(name, value, seconds, preview) {
    return name + "=" + value + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + seconds + (preview ? "" : "; Secure");
}

export function clearSession(preview) {
    return setCookie("session", "", 0, preview);
}

async function digest(token) {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}

export function workspaceMember(identity, env) {
    // Enable additional corporations here with their own independent manager lists.
    const workspaces = new Map([[98791779, { ticker: "NWMIN", managers: env.NWMIN_MANAGERS ?? "" }]]);
    const workspace = workspaces.get(identity.corporation);
    if (!workspace) throw new Problem(403, "Sign in with an active NWMIN character.");
    const manager = workspace.managers.split(",").some(id => id.trim() === String(identity.pilot));
    return { corporation: identity.corporation, ticker: workspace.ticker, pilot: identity.pilot,
        name: identity.name, manager };
}

export async function corporationOf(pilot) {
    const message = "Membership check unavailable. Try again later.";
    const profile = await identityJson(`https://esi.evetech.net/characters/${pilot}/`, { headers: esiHeaders }, message);
    if (!Number.isSafeInteger(profile?.corporation_id) || profile.corporation_id < 1) throw new Problem(503, message);
    return profile.corporation_id;
}

function redirect(location, cookies) {
    const headers = new Headers({ Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    for (const value of cookies) headers.append("Set-Cookie", value);
    return new Response(null, { status: 303, headers });
}

export function beginLogin(env, profileRevision) {
    if (!env.EVE_CLIENT_ID || !env.EVE_CLIENT_SECRET || !env.PUBLIC_ORIGIN?.startsWith("https://")) {
        throw new Problem(503, "The administrator needs to configure EVE sign-in.");
    }
    const state = profileRevision ? ["skills", profileRevision, secret()].join(".") : secret();
    const query = new URLSearchParams({ response_type: "code", client_id: env.EVE_CLIENT_ID,
        redirect_uri: env.PUBLIC_ORIGIN + "/auth/callback", scope: profileRevision ? skillScope : "", state });
    return redirect(login + "authorize?" + query, [setCookie("state", state, 600, false)]);
}

export async function finishLogin(request, env, allowSkillImport = true) {
    const params = new URL(request.url).searchParams;
    const state = cookie(request, "state");
    if (!state || state !== params.get("state") || !params.get("code")) {
        throw new Problem(400, "Sign-in cancelled or expired. Return to the workspace and sign in again.");
    }
    const importingSkills = state.startsWith("skills.");
    if (importingSkills && !allowSkillImport) {
        throw new Problem(403, "Skill import is unavailable in the web beta. Sign in again.");
    }
    const grant = await identityJson(login + "token", {
        method: "POST",
        headers: { Authorization: "Basic " + btoa(env.EVE_CLIENT_ID + ":" + env.EVE_CLIENT_SECRET) },
        body: new URLSearchParams({ grant_type: "authorization_code", code: params.get("code"),
            redirect_uri: env.PUBLIC_ORIGIN + "/auth/callback" })
    }, "EVE sign-in failed. Please try again.", 401);
    const access_token = grant?.access_token;
    if (typeof access_token !== "string" || !access_token || access_token.length > 16000) {
        throw new Problem(503, "EVE sign-in returned an incomplete response. Please try again.");
    }
    let payload;
    try {
        const result = await jwtVerify(access_token, keys, {
            issuer: ["login.eveonline.com", "https://login.eveonline.com", "https://login.eveonline.com/"],
            algorithms: ["RS256"], audience: env.EVE_CLIENT_ID, requiredClaims: ["exp", "sub", "name"]
        });
        payload = result.payload;
    } catch (error) {
        if (error instanceof errors.JWKSTimeout || error instanceof TypeError) throw new Problem(503, "EVE identity verification is temporarily unavailable.");
        if (error instanceof errors.JOSEError) throw new Problem(401, "Invalid EVE identity. Sign in again.");
        throw error;
    }
    const pilot = Number(/^CHARACTER:EVE:(\d+)$/.exec(payload.sub)?.[1]);
    if (!Number.isSafeInteger(pilot) || pilot < 1 || typeof payload.name !== "string" || !payload.name.trim() ||
        payload.name.length > 100 || !Array.isArray(payload.aud) || !payload.aud.includes("EVE Online")) {
        throw new Problem(401, "Invalid EVE identity.");
    }
    if (importingSkills) {
        const { member } = await authenticate(request, env, false);
        if (member.pilot !== pilot) throw new Problem(403, "Authorize the same pilot who joined the program.");
        const scopes = Array.isArray(payload.scp) ? payload.scp : String(payload.scp ?? "").split(" ");
        if (!scopes.includes(skillScope)) throw new Problem(403, "Authorize skill access to import your profile.");
        const {results}=await env.DB.prepare("SELECT DISTINCT r.key AS name FROM production_pools p,json_each(p.requirements) r WHERE corporation=? LIMIT 5001")
            .bind(member.corporation).all();
        if (results.length > 5000) throw new Problem(422, "There are too many pool skill names for one import. Your profile was kept.");
        const skills = await industrySkills(pilot, access_token,results.map(r=>r.name));
        await saveProfile(env.DB, member, { skills, revision: state.split(".")[1] }, "EVE import");
        return redirect("/producers.html", [setCookie("state", "", 0, false)]);
    }
    return browserLogin(env, { pilot, name: payload.name, corporation: await corporationOf(pilot) }, false);
}

async function issue(db, member, kind, expires, verified) {
    const token = secret();
    await db.prepare("INSERT INTO sessions(digest,corporation,pilot,name,kind,expires,verified) VALUES (?,?,?,?,?,?,?)")
        .bind(await digest(token), member.corporation, member.pilot, member.name, kind, expires, verified).run();
    return token;
}

export async function browserLogin(env, identity, preview) {
    const member = workspaceMember(identity, env);
    await env.DB.prepare("DELETE FROM sessions WHERE expires <= ?").bind(now()).run();
    const token = await issue(env.DB, member, "browser", now() + sessionSeconds, now());
    return redirect("/", [setCookie("state", "", 0, preview), setCookie("session", token, sessionSeconds, preview)]);
}

export async function authenticate(request, env, preview) {
    const authorization = request.headers.get("Authorization");
    const token = authorization ? /^Bearer ([a-f0-9-]{72})$/.exec(authorization)?.[1] : cookie(request, "session");
    const expired = new Problem(401, "Please sign in again.");
    if (!token || !/^[a-f0-9-]{72}$/.test(token)) throw expired;
    const session = await env.DB.prepare("SELECT * FROM sessions WHERE digest=? AND kind=? AND expires>?")
        .bind(await digest(token), authorization ? "desktop" : "browser", now()).first();
    if (!session) throw expired;
    if (!preview && session.verified <= now() - 900) {
        if (await corporationOf(session.pilot) !== session.corporation) {
            await env.DB.prepare("DELETE FROM sessions WHERE pilot=? AND corporation=?")
                .bind(session.pilot, session.corporation).run();
            throw expired;
        }
        const checked = now();
        const refreshed = await env.DB.prepare("UPDATE sessions SET verified=? WHERE digest=? AND expires>? RETURNING verified")
            .bind(checked, session.digest, checked).first();
        if (!refreshed) throw expired;
        session.verified = refreshed.verified;
    }
    return { session, member: workspaceMember(session, env) };
}

export async function pairCode(db, session) {
    if (session.kind !== "browser") throw new Problem(403, "Pair from the website.");
    return issue(db, session, "pair", Math.min(now() + 90, session.expires), session.verified);
}

export async function redeem(env, code) {
    if (typeof code !== "string" || !/^[a-f0-9-]{72}$/.test(code)) throw new Problem(400, "Check your desktop code.");
    const previous = await digest(code);
    const token = secret();
    const next = await digest(token);
    const timestamp = now();
    const session = await env.DB.prepare("UPDATE sessions SET digest=?,kind='desktop',expires=? WHERE digest=? AND kind='pair' AND expires>? RETURNING corporation,pilot,name")
        .bind(next, timestamp + sessionSeconds, previous, timestamp).first();
    if (!session) throw new Problem(401, "Desktop code expired or already used.");
    workspaceMember(session, env);
    return token;
}
