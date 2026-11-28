import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import express from "express";
import { GoogleGenAI, Type } from "@google/genai";

const app = express();
app.use(express.json());

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const sessions = new Map();
const JOBS_FILE = path.resolve("jobs.json");

const DEFAULT_SEED_JOBS = [
  {
    id: "custom_seed_1",
    title: "External Sales Specialist",
    company: "KZN Commercial Solutions",
    location: "Durban",
    salary: "R28,000 + Commission",
    description: "B2B client acquisition, pipeline follow-ups, and contract negotiation across regional accounts.",
    url: "https://example.com/jobs/external-sales",
    source: "local-employer",
    createdAt: new Date().toISOString()
  },
  {
    id: "custom_seed_2",
    title: "Outbound Sales & Lead Advisor",
    company: "Midlands Growth Hub",
    location: "Pietermaritzburg",
    salary: "R18,000 + Incentives",
    description: "Outbound calling, CRM tracking, and setting qualified discovery meetings for local businesses.",
    url: "https://example.com/jobs/outbound-advisor",
    source: "local-employer",
    createdAt: new Date().toISOString()
  }
];

// --- ADMIN AUTH MIDDLEWARE ---

function verifyAdminKey(providedKey) {
  const expectedKey = process.env.ADMIN_API_KEY;
  if (!expectedKey || !providedKey) return false;

  const a = Buffer.from(String(providedKey));
  const b = Buffer.from(String(expectedKey));
  if (a.length !== b.length) return false;

  return crypto.timingSafeEqual(a, b);
}

function requireAdmin(req, res, next) {
  if (!process.env.ADMIN_API_KEY) {
    return res.status(500).json({ error: "Server ADMIN_API_KEY is not configured." });
  }

  const headerKey = req.get("x-api-key");
  const authHeader = req.get("authorization") || "";
  const bearerKey = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
  const providedKey = headerKey || bearerKey;

  if (!verifyAdminKey(providedKey)) {
    return res.status(401).json({ error: "Unauthorized: Invalid or missing admin API key." });
  }

  return next();
}

// --- PERSISTENCE LAYER (SUPABASE OR LOCAL jobs.json) ---

function isSupabaseEnabled() {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

function supabaseHeaders(extra = {}) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    ...extra
  };
}

async function ensureLocalJobsFile() {
  try {
    await fs.access(JOBS_FILE);
  } catch {
    await fs.writeFile(JOBS_FILE, JSON.stringify(DEFAULT_SEED_JOBS, null, 2), "utf8");
  }
}

async function loadCustomJobs() {
  if (isSupabaseEnabled()) {
    const url = `${process.env.SUPABASE_URL}/rest/v1/jobs?select=*&order=created_at.desc`;
    const res = await fetch(url, { headers: supabaseHeaders() });
    if (!res.ok) {
      console.error("Supabase load failed:", await res.text());
      return DEFAULT_SEED_JOBS;
    }
    const rows = await res.json();
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      company: r.company,
      location: r.location,
      salary: r.salary || "Market related",
      description: r.description || "",
      url: r.url || "https://example.com/apply",
      source: r.source || "local-employer",
      createdAt: r.created_at
    }));
  }

  await ensureLocalJobsFile();
  const raw = await fs.readFile(JOBS_FILE, "utf8");
  return JSON.parse(raw);
}

async function addCustomJob({ title, company, location, salary, description, url, applyUrl }) {
  const job = {
    id: `custom_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title: String(title).trim(),
    company: String(company).trim(),
    location: String(location).trim(),
    salary: String(salary || "Market related").trim(),
    description: String(description || "Local vacancy submitted by employer.").trim(),
    url: String(url || applyUrl || "https://example.com/apply").trim(),
    source: "local-employer",
    createdAt: new Date().toISOString()
  };

  if (isSupabaseEnabled()) {
    const endpoint = `${process.env.SUPABASE_URL}/rest/v1/jobs`;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: supabaseHeaders({ Prefer: "return=representation" }),
      body: JSON.stringify({
        id: job.id,
        title: job.title,
        company: job.company,
        location: job.location,
        salary: job.salary,
        description: job.description,
        url: job.url,
        source: job.source,
        created_at: job.createdAt
      })
    });

    if (!res.ok) {
      throw new Error(`Supabase insert failed: ${await res.text()}`);
    }
    return job;
  }

  const jobs = await loadCustomJobs();
  jobs.unshift(job);
  await fs.writeFile(JOBS_FILE, JSON.stringify(jobs, null, 2), "utf8");
  return job;
}

async function deleteCustomJob(jobId) {
  if (isSupabaseEnabled()) {
    const endpoint = `${process.env.SUPABASE_URL}/rest/v1/jobs?id=eq.${encodeURIComponent(jobId)}`;
    const res = await fetch(endpoint, {
      method: "DELETE",
      headers: supabaseHeaders({ Prefer: "return=representation" })
    });

    if (!res.ok) {
      throw new Error(`Supabase delete failed: ${await res.text()}`);
    }

    const deletedRows = await res.json();
    return deletedRows[0] || null;
  }

  const jobs = await loadCustomJobs();
  const index = jobs.findIndex((j) => j.id === jobId);
  if (index === -1) return null;

  const [removed] = jobs.splice(index, 1);
  await fs.writeFile(JOBS_FILE, JSON.stringify(jobs, null, 2), "utf8");
  return removed;
}

// --- SESSION & WHATSAPP HELPERS ---

function getSession(userId) {
  if (!sessions.has(userId)) {
    sessions.set(userId, {
      history: [],
      roleQuery: null,
      locationName: null,
      lastJobs: [],
      postingJob: null
    });
  }
  return sessions.get(userId);
}

async function sendWhatsApp(to, payload) {
  const url = `https://graph.facebook.com/v26.0/${process.env.PHONE_NUMBER_ID}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to,
      ...payload
    })
  });

  if (!res.ok) {
    console.error("WhatsApp send failed:", await res.text());
  }
}

async function sendText(to, text) {
  await sendWhatsApp(to, {
    type: "text",
    text: { body: text }
  });
}

async function sendLocationPrompt(to, bodyText) {
  await sendWhatsApp(to, {
    type: "interactive",
    interactive: {
      type: "location_request_message",
      body: { text: bodyText },
      action: { name: "send_location" }
    }
  });
}

async function sendJobList(to, bodyText, jobs) {
  await sendWhatsApp(to, {
    type: "interactive",
    interactive: {
      type: "list",
      header: { type: "text", text: "Recommended Jobs" },
      body: { text: bodyText.slice(0, 1024) },
      footer: { text: "Tap a job to view full details" },
      action: {
        button: "Select a Job",
        sections: [
          {
            title: "Local Matches",
            rows: jobs.slice(0, 10).map((job, i) => ({
              id: `job_${i}`,
              title: job.title.slice(0, 24),
              description: `${job.company} • ${job.location}`.slice(0, 72)
            }))
          }
        ]
      }
    }
  });
}

// --- EMPLOYER WHATSAPP POSTING FLOW ---

const POST_STEPS = [
  { key: "title", prompt: "Great, let's post a local job. What is the *job title*? (Type *cancel* anytime to stop)" },
  { key: "company", prompt: "What is the *business or company name*?" },
  { key: "location", prompt: "Which *suburb, town, or city* is the role in?" },
  { key: "salary", prompt: "What is the *pay or salary* (e.g., R22,000/month or Commission + retainer)?" },
  { key: "description", prompt: "Write a short *job description* (key duties or requirements)." },
  { key: "url", prompt: "Send an *application link or contact/apply URL* (or type *skip* to use a placeholder link)." }
];

async function handleEmployerPostingStep(from, session, incomingText) {
  if (incomingText.toLowerCase() === "cancel") {
    session.postingJob = null;
    await sendText(from, "Job posting cancelled. What kind of job or help do you need?");
    return true;
  }

  const draft = session.postingJob;

  if (draft.awaitingKey) {
    if (!verifyAdminKey(incomingText)) {
      await sendText(from, "Invalid admin key. Enter the *admin API key* or type *cancel*.");
      return true;
    }
    draft.awaitingKey = false;
    await sendText(from, POST_STEPS[0].prompt);
    return true;
  }

  const currentStep = POST_STEPS[draft.stepIndex];

  if (currentStep.key === "url" && incomingText.toLowerCase() === "skip") {
    draft.data.url = "https://example.com/apply";
  } else {
    draft.data[currentStep.key] = incomingText;
  }

  draft.stepIndex += 1;

  if (draft.stepIndex < POST_STEPS.length) {
    await sendText(from, POST_STEPS[draft.stepIndex].prompt);
    return true;
  }

  const created = await addCustomJob(draft.data);
  session.postingJob = null;

  await sendText(
    from,
    `Saved & published to local job search!\n\n*ID:* ${created.id}\n*Title:* ${created.title}\n*Company:* ${created.company}\n*Location:* ${created.location}\n*Pay:* ${created.salary}\n\nJob seekers searching near ${created.location} can now discover this role.`
  );
  return true;
}

// --- LOCATION & JOB SEARCH ---

async function reverseGeocode(lat, lng) {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}`;
    const res = await fetch(url, {
      headers: { "User-Agent": "WhatsAppLocalJobBot/1.0" }
    });
    const data = await res.json();
    const a = data.address || {};
    return a.suburb || a.city || a.town || a.municipality || "Durban";
  } catch {
    return "Durban";
  }
}

function filterCustomJobs(allJobs, roleQuery, locationName) {
  const q = (roleQuery || "").toLowerCase().trim();
  const loc = (locationName || "").toLowerCase().trim();

  return allJobs.filter((job) => {
    const locMatch =
      !loc ||
      job.location.toLowerCase().includes(loc) ||
      loc.includes(job.location.toLowerCase());
    const roleMatch =
      !q ||
      job.title.toLowerCase().includes(q) ||
      job.description.toLowerCase().includes(q) ||
      q.split(/\s+/).some(
        (word) =>
          word.length > 2 &&
          (job.title.toLowerCase().includes(word) || job.description.toLowerCase().includes(word))
      );
    return locMatch && roleMatch;
  });
}

async function findLocalJobs(roleQuery, locationName) {
  const storedJobs = await loadCustomJobs();
  const localMatches = filterCustomJobs(storedJobs, roleQuery, locationName);
  const { ADZUNA_APP_ID, ADZUNA_APP_KEY } = process.env;

  let externalMatches = [];
  if (ADZUNA_APP_ID && ADZUNA_APP_KEY) {
    const params = new URLSearchParams({
      app_id: ADZUNA_APP_ID,
      app_key: ADZUNA_APP_KEY,
      results_per_page: "5",
      what: roleQuery || "sales",
      where: locationName || "Durban",
      distance: "25"
    });

    const res = await fetch(`https://api.adzuna.com/v1/api/jobs/za/search/1?${params}`);
    if (res.ok) {
      const data = await res.json();
      externalMatches = (data.results || []).map((item) => ({
        title: item.title?.replace(/<[^>]*>/g, "") || "Open Role",
        company: item.company?.display_name || "Local Employer",
        location: item.location?.display_name || locationName,
        salary:
          item.salary_min && item.salary_max
            ? `R${Math.round(item.salary_min).toLocaleString()} - R${Math.round(item.salary_max).toLocaleString()}`
            : "Market related",
        description: item.description?.replace(/<[^>]*>/g, "").slice(0, 320) || "Local vacancy.",
        url: item.redirect_url,
        source: "adzuna"
      }));
    }
  }

  const combined = [...localMatches, ...externalMatches];
  if (combined.length > 0) return combined.slice(0, 10);

  return storedJobs.slice(0, 10);
}

// --- CONVERSATIONAL STEP WITH GEMINI ---

async function stepConversation(session, userMessage) {
  session.history.push({ role: "user", text: userMessage });
  if (session.history.length > 8) session.history.shift();

  const prompt = `
You are a helpful WhatsApp job-matching assistant.
Known info:
- roleQuery: ${session.roleQuery || "UNKNOWN"}
- locationName: ${session.locationName || "UNKNOWN"}

Chat history:
${session.history.map((m) => `${m.role}: ${m.text}`).join("\n")}

Extract any target job role/skills and any suburb/city/area from the user's messages.
- If roleQuery is UNKNOWN, ask what roles or skills they want.
- If roleQuery is known and locationName is UNKNOWN, set askLocation: true and ask for their area or location pin.
- If both roleQuery and locationName are known, set searchNow: true and write a short line saying you're checking local matches.
Keep reply under 260 characters.
`;

  const response = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: prompt,
    config: {
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          roleQuery: { type: Type.STRING, nullable: true },
          locationName: { type: Type.STRING, nullable: true },
          askLocation: { type: Type.BOOLEAN },
          searchNow: { type: Type.BOOLEAN },
          reply: { type: Type.STRING }
        },
        required: ["askLocation", "searchNow", "reply"]
      }
    }
  });

  const data = JSON.parse(response.text);
  if (data.roleQuery) session.roleQuery = data.roleQuery;
  if (data.locationName) session.locationName = data.locationName;
  session.history.push({ role: "assistant", text: data.reply });
  return data;
}

// --- ROUTES ---

app.get("/", (_req, res) => {
  res.json({
    status: "OK",
    storage: isSupabaseEnabled() ? "supabase" : "local-json (jobs.json)"
  });
});

app.get("/jobs", async (_req, res) => {
  try {
    const jobs = await loadCustomJobs();
    res.json({ storage: isSupabaseEnabled() ? "supabase" : "local-json", count: jobs.length, jobs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/post-job", requireAdmin, async (req, res) => {
  try {
    const { title, company, location, salary, description, url, applyUrl } = req.body || {};

    if (!title || !company || !location) {
      return res.status(400).json({
        error: "Missing required fields: title, company, and location are required."
      });
    }

    const job = await addCustomJob({ title, company, location, salary, description, url, applyUrl });
    return res.status(201).json({
      message: "Job saved to persistent storage.",
      storage: isSupabaseEnabled() ? "supabase" : "local-json",
      job
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.delete("/jobs/:id", requireAdmin, async (req, res) => {
  try {
    const removed = await deleteCustomJob(req.params.id);
    if (!removed) {
      return res.status(404).json({ error: `Job '${req.params.id}' not found.` });
    }

    return res.status(200).json({
      message: "Job removed from search pool.",
      deletedJob: removed
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === process.env.VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

app.post("/webhook", async (req, res) => {
  res.sendStatus(200);

  try {
    const msg = req.body.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    if (!msg) return;

    const from = msg.from;
    const session = getSession(from);

    if (msg.type === "interactive" && msg.interactive?.list_reply) {
      const index = Number(msg.interactive.list_reply.id.replace("job_", ""));
      const job = session.lastJobs[index];
      if (job) {
        await sendText(
          from,
          `*${job.title}*\n*Company:* ${job.company}\n*Location:* ${job.location}\n*Pay:* ${job.salary}\n\n${job.description}\n\n*Apply:* ${job.url}\n\nType *reset* to start a new search or *post job* to list a vacancy.`
        );
      }
      return;
    }

    let incomingText = "";
    if (msg.type === "location") {
      const { latitude, longitude, name, address } = msg.location;
      const area = name || address || (await reverseGeocode(latitude, longitude));
      session.locationName = area;
      incomingText = `User shared location: ${area}`;
    } else if (msg.type === "text") {
      incomingText = msg.text.body.trim();

      if (incomingText.toLowerCase() === "reset") {
        sessions.delete(from);
        await sendText(from, "Search reset. What kind of job or skills are you looking for?");
        return;
      }

      if (!session.postingJob && incomingText.toLowerCase() === "post job") {
        const needsKey = Boolean(process.env.ADMIN_API_KEY);
        session.postingJob = { awaitingKey: needsKey, stepIndex: 0, data: {} };
        await sendText(
          from,
          needsKey
            ? "Enter the *admin API key* to post a vacancy (or type *cancel*):"
            : POST_STEPS[0].prompt
        );
        return;
      }

      if (session.postingJob) {
        await handleEmployerPostingStep(from, session, incomingText);
        return;
      }
    } else {
      await sendText(from, "Please send a text message or share your location.");
      return;
    }

    const step = await stepConversation(session, incomingText);

    if (step.askLocation && !session.locationName) {
      await sendLocationPrompt(from, step.reply);
      return;
    }

    if (step.searchNow && session.roleQuery && session.locationName) {
      const jobs = await findLocalJobs(session.roleQuery, session.locationName);
      session.lastJobs = jobs;
      await sendJobList(
        from,
        `Found ${jobs.length} roles for "${session.roleQuery}" near ${session.locationName}:`,
        jobs
      );
      return;
    }

    await sendText(from, step.reply);
  } catch (err) {
    console.error("Error handling webhook:", err);
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  if (!isSupabaseEnabled()) await ensureLocalJobsFile();
  console.log(`Server running on port ${PORT} (${isSupabaseEnabled() ? "Supabase" : "jobs.json"})`);
});
