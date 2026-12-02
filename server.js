#!/usr/bin/env node
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.PORT) || 3847;
const HOST = process.env.HOST || '127.0.0.1';
const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const DB_FILE = path.join(CLAUDE_DIR, 'sessions_db.json');
const NOTES_FILE = path.join(CLAUDE_DIR, 'session_notes.json');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const INDEX_FILE = path.join(__dirname, 'index.html');

const CHUNK_BYTES = 256 * 1024;
const metadataCache = new Map();

function readJsonObject(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    console.error(`Error reading ${path.basename(filePath)}:`, err.message);
    return {};
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpFile = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpFile, filePath);
}

function readDb() {
  return readJsonObject(DB_FILE);
}

function writeDbAtomic(data) {
  writeJsonAtomic(DB_FILE, data);
}

function readNotes() {
  return readJsonObject(NOTES_FILE);
}

function writeNotesAtomic(data) {
  writeJsonAtomic(NOTES_FILE, data);
}

function normalizeTags(input) {
  let rawList = [];
  if (Array.isArray(input)) {
    rawList = input;
  } else if (typeof input === 'string') {
    rawList = input.split(',');
  }
  const seen = new Set();
  const result = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const tag = item.trim().replace(/^#+/, '').trim().slice(0, 32);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
    if (result.length >= 12) break;
  }
  return result;
}

const IS_WINDOWS = process.platform === 'win32';
const SESSIONS_DIR = path.join(CLAUDE_DIR, 'sessions');

// Claude Code replaces every non-alphanumeric char (/, ., \, :) with '-' in project dir names
function encodeProjectSlug(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

function extractUserText(message) {
  if (!message) return null;
  let text = '';
  if (typeof message.content === 'string') {
    text = message.content;
  } else if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        text = block.text;
        break;
      }
    }
  }
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  if (
    text.startsWith('This session is being continued from a previous conversation') ||
    text.startsWith('<local-command') ||
    text.startsWith('<command-')
  ) {
    return null;
  }
  return text.length > 80 ? text.slice(0, 77) + '...' : text;
}

function extractJsonlMetadata(filePath, mtimeMs) {
  const cached = metadataCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached.data;
  }

  let customTitle = null;
  let aiTitle = null;
  let agentName = null;
  let firstUserMsg = null;
  let originalCwd = null;

  const processLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') return;

    const hasTitle =
      trimmed.includes('"customTitle"') ||
      trimmed.includes('"aiTitle"') ||
      trimmed.includes('"agentName"');
    const needCwd = !originalCwd && trimmed.includes('"cwd"');
    const needUser = !firstUserMsg && trimmed.includes('"user"');

    if (!hasTitle && !needCwd && !needUser) return;

    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (!originalCwd && typeof obj.cwd === 'string' && obj.cwd.trim().length > 0) {
      originalCwd = obj.cwd.trim();
    }
    if (typeof obj.customTitle === 'string' && obj.customTitle.trim()) {
      customTitle = obj.customTitle.trim();
    }
    if (typeof obj.aiTitle === 'string' && obj.aiTitle.trim()) {
      aiTitle = obj.aiTitle.trim();
    }
    if (typeof obj.agentName === 'string' && obj.agentName.trim()) {
      agentName = obj.agentName.trim();
    }
    if (!firstUserMsg && obj.type === 'user' && !obj.isMeta) {
      const candidate = extractUserText(obj.message);
      if (candidate) {
        firstUserMsg = candidate;
      }
    }
  };

  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    const decoder = new StringDecoder('utf8');
    let remainder = '';

    try {
      let bytesRead = 0;
      while ((bytesRead = fs.readSync(fd, buf, 0, CHUNK_BYTES, null)) > 0) {
        const text = remainder + decoder.write(buf.subarray(0, bytesRead));
        let start = 0;
        let idx = text.indexOf('\n');
        while (idx !== -1) {
          processLine(text.slice(start, idx));
          start = idx + 1;
          idx = text.indexOf('\n', start);
        }
        remainder = text.slice(start);
      }
      const tail = remainder + decoder.end();
      if (tail) processLine(tail);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Ignore unreadable files
  }

  const data = {
    session_name: customTitle || aiTitle || agentName || firstUserMsg || null,
    original_cwd: originalCwd || null,
  };

  metadataCache.set(filePath, { mtimeMs, data });
  return data;
}

// Finds the Windows Terminal tab whose title contains $env:CLAUDE_SESSION_NAME, selects it and raises its window.
// The name travels via env var so it is never parsed as PowerShell code.
const WT_FOCUS_SCRIPT = [
  'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes',
  '$A = [System.Windows.Automation.AutomationElement]',
  '$name = $env:CLAUDE_SESSION_NAME',
  '$winCond = New-Object System.Windows.Automation.PropertyCondition($A::ClassNameProperty, "CASCADIA_HOSTING_WINDOW_CLASS")',
  '$tabCond = New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem)',
  'foreach ($w in $A::RootElement.FindAll("Children", $winCond)) {',
  '  $i = 0',
  '  foreach ($t in $w.FindAll("Descendants", $tabCond)) {',
  '    if ($t.Current.Name.Contains($name)) {',
  '      $t.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select()',
  // Windows blocks SetForegroundWindow from background processes; asking wt itself restores and raises the window.
  // shortcut: -w 0 raises the most recent WT window; with several windows the tab is selected but another window may come up
  '      Start-Process wt.exe -ArgumentList "-w 0 focus-tab -t $i" -Wait',
  '      "focused"; exit',
  '    }',
  '    $i++',
  '  }',
  '}',
  '"not-found"',
].join('\n');

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// Windows has no ps/lsof: Claude Code keeps ~/.claude/sessions/<pid>.json with pid, sessionId and cwd
function getActiveClaudeProcessesWindows() {
  const activeProcesses = [];
  let files = [];
  try {
    files = fs.readdirSync(SESSIONS_DIR).filter((f) => f.endsWith('.json'));
  } catch {
    return activeProcesses;
  }
  for (const file of files) {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, file), 'utf8'));
      const pid = Number(info.pid);
      if (!pid || typeof info.sessionId !== 'string' || !isPidAlive(pid)) continue;
      activeProcesses.push({
        pid,
        args: '',
        resumeSessionId: info.sessionId,
        cwd: typeof info.cwd === 'string' ? info.cwd : null,
      });
    } catch {
      // Stale or half-written file
    }
  }
  return activeProcesses;
}

async function getActiveClaudeProcesses() {
  if (IS_WINDOWS) return getActiveClaudeProcessesWindows();
  const activeProcesses = [];
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,args='], {
      timeout: 3000,
      maxBuffer: 1024 * 1024,
    });
    const lines = stdout.split('\n');
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = line.match(/^(\d+)\s+(.*)$/);
      if (!match) continue;
      const pid = Number(match[1]);
      const args = match[2];
      const argv0 = args.trim().split(/\s+/)[0] || '';

      if (pid === process.pid) continue;
      if (path.basename(argv0) !== 'claude') continue;

      let resumeSessionId = null;
      const resumeMatch = args.match(/--resume(?:=|\s+)([0-9a-fA-F-]{8,})/);
      if (resumeMatch) {
        resumeSessionId = resumeMatch[1];
      }

      activeProcesses.push({ pid, args, resumeSessionId, cwd: null });
    }
  } catch (err) {
    console.error('ps inspection failed:', err.message);
  }

  await Promise.all(
    activeProcesses.map(async (proc) => {
      try {
        const { stdout } = await execFileAsync(
          'lsof',
          ['-a', '-p', String(proc.pid), '-d', 'cwd', '-Fn'],
          { timeout: 2500 }
        );
        for (const l of stdout.split('\n')) {
          if (l.startsWith('n') && l.length > 1) {
            proc.cwd = l.slice(1).trim();
            break;
          }
        }
      } catch {
        // Process may have exited or lack permission
      }
    })
  );

  return activeProcesses;
}

function scanProjectsJsonl() {
  const bySlug = new Map();
  const bySessionId = new Map();
  if (!fs.existsSync(PROJECTS_DIR)) return { bySlug, bySessionId };

  let projectDirs = [];
  try {
    projectDirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true });
  } catch {
    return { bySlug, bySessionId };
  }

  for (const dirEntry of projectDirs) {
    if (!dirEntry.isDirectory()) continue;
    const slug = dirEntry.name;
    const fullDir = path.join(PROJECTS_DIR, slug);
    let files = [];
    try {
      files = fs.readdirSync(fullDir, { withFileTypes: true });
    } catch {
      continue;
    }

    const jsonlFiles = [];
    for (const fileEntry of files) {
      if (!fileEntry.isFile() || !fileEntry.name.endsWith('.jsonl')) continue;
      const sessionId = fileEntry.name.slice(0, -'.jsonl'.length);
      const filePath = path.join(fullDir, fileEntry.name);
      try {
        const stat = fs.statSync(filePath);
        const item = {
          sessionId,
          filePath,
          mtimeMs: stat.mtimeMs,
          slug,
        };
        jsonlFiles.push(item);
        const existing = bySessionId.get(sessionId);
        if (!existing || item.mtimeMs > existing.mtimeMs) {
          bySessionId.set(sessionId, item);
        }
      } catch {
        // Ignore transient file errors
      }
    }

    jsonlFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (jsonlFiles.length > 0) {
      bySlug.set(slug, jsonlFiles);
    }
  }

  return { bySlug, bySessionId };
}

async function buildSessionsPayload() {
  const db = readDb();
  const notes = readNotes();
  const [activeProcs, { bySlug, bySessionId }] = await Promise.all([
    getActiveClaudeProcesses(),
    Promise.resolve(scanProjectsJsonl()),
  ]);

  const now = Date.now();
  const activeSessionIds = new Set();
  const discoveredActiveMeta = new Map();

  for (const proc of activeProcs) {
    if (proc.resumeSessionId) {
      activeSessionIds.add(proc.resumeSessionId);
      const jsonlItem = bySessionId.get(proc.resumeSessionId);
      discoveredActiveMeta.set(proc.resumeSessionId, {
        cwd: proc.cwd || '',
        mtimeMs: jsonlItem ? jsonlItem.mtimeMs : now,
      });
    } else if (proc.cwd) {
      const slug = encodeProjectSlug(proc.cwd);
      const files = bySlug.get(slug);
      if (files && files.length > 0) {
        const latest = files[0];
        const dbRecord = db[latest.sessionId];
        const closedAtMs = dbRecord && dbRecord.last_closed_at ? Date.parse(dbRecord.last_closed_at) : 0;
        if (!closedAtMs || latest.mtimeMs > closedAtMs) {
          activeSessionIds.add(latest.sessionId);
          discoveredActiveMeta.set(latest.sessionId, {
            cwd: proc.cwd,
            mtimeMs: latest.mtimeMs,
          });
        }
      }
    }
  }

  const mergedMap = new Map();

  for (const [sid, record] of Object.entries(db)) {
    const jsonlItem = bySessionId.get(sid);
    const jsonlMeta = jsonlItem ? extractJsonlMetadata(jsonlItem.filePath, jsonlItem.mtimeMs) : null;
    const effectiveCwd = (jsonlMeta && jsonlMeta.original_cwd) || record.cwd || '';
    const effectiveProjectName = effectiveCwd
      ? path.basename(effectiveCwd)
      : (record.project_name || 'unknown');

    const noteEntry = notes[sid];
    const noteText =
      noteEntry && typeof noteEntry.text === 'string'
        ? noteEntry.text
        : (typeof record.note === 'string' ? record.note : '');
    const noteTags = noteEntry && Array.isArray(noteEntry.tags) ? normalizeTags(noteEntry.tags) : [];
    const noteUpdatedAt =
      noteEntry && typeof noteEntry.updated_at === 'string' ? noteEntry.updated_at : null;

    mergedMap.set(sid, {
      session_id: sid,
      session_name: jsonlMeta ? jsonlMeta.session_name : null,
      cwd: effectiveCwd,
      project_name: effectiveProjectName,
      last_closed_at: record.last_closed_at || null,
      close_count: Number(record.close_count) || 0,
      reason: record.reason || '',
      note: noteText,
      tags: noteTags,
      note_updated_at: noteUpdatedAt,
      active: activeSessionIds.has(sid),
      in_db: true,
    });
  }

  for (const sid of activeSessionIds) {
    if (!mergedMap.has(sid)) {
      const activeMeta = discoveredActiveMeta.get(sid) || {};
      const jsonlItem = bySessionId.get(sid);
      const jsonlMeta = jsonlItem ? extractJsonlMetadata(jsonlItem.filePath, jsonlItem.mtimeMs) : null;
      const effectiveCwd = (jsonlMeta && jsonlMeta.original_cwd) || activeMeta.cwd || '';
      const effectiveProjectName = effectiveCwd ? path.basename(effectiveCwd) : 'sesión activa';
      const noteEntry = notes[sid];

      mergedMap.set(sid, {
        session_id: sid,
        session_name: jsonlMeta ? jsonlMeta.session_name : null,
        cwd: effectiveCwd,
        project_name: effectiveProjectName,
        last_closed_at: activeMeta.mtimeMs ? new Date(activeMeta.mtimeMs).toISOString() : new Date().toISOString(),
        close_count: 0,
        reason: 'active',
        note: noteEntry && typeof noteEntry.text === 'string' ? noteEntry.text : '',
        tags: noteEntry && Array.isArray(noteEntry.tags) ? normalizeTags(noteEntry.tags) : [],
        note_updated_at: noteEntry && typeof noteEntry.updated_at === 'string' ? noteEntry.updated_at : null,
        active: true,
        in_db: false,
      });
    }
  }

  // Every other transcript on disk, so history shows up without the SessionEnd hook
  for (const [sid, jsonlItem] of bySessionId) {
    if (mergedMap.has(sid)) continue;
    const jsonlMeta = extractJsonlMetadata(jsonlItem.filePath, jsonlItem.mtimeMs);
    const effectiveCwd = jsonlMeta.original_cwd || '';
    const noteEntry = notes[sid];
    mergedMap.set(sid, {
      session_id: sid,
      session_name: jsonlMeta.session_name,
      cwd: effectiveCwd,
      project_name: effectiveCwd ? path.basename(effectiveCwd) : jsonlItem.slug,
      last_closed_at: new Date(jsonlItem.mtimeMs).toISOString(),
      close_count: 0,
      reason: '',
      note: noteEntry && typeof noteEntry.text === 'string' ? noteEntry.text : '',
      tags: noteEntry && Array.isArray(noteEntry.tags) ? normalizeTags(noteEntry.tags) : [],
      note_updated_at: noteEntry && typeof noteEntry.updated_at === 'string' ? noteEntry.updated_at : null,
      active: false,
      in_db: false,
    });
  }

  const sessions = Array.from(mergedMap.values()).sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    const tA = a.last_closed_at ? Date.parse(a.last_closed_at) : 0;
    const tB = b.last_closed_at ? Date.parse(b.last_closed_at) : 0;
    return tB - tA;
  });

  const activeCount = sessions.filter((s) => s.active).length;

  return {
    sessions,
    active_count: activeCount,
    closed_count: sessions.length - activeCount,
    total_count: sessions.length,
    terminal: IS_WINDOWS ? 'Windows Terminal' : 'Ghostty',
    updated_at: new Date().toISOString(),
  };
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 16384) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/') {
    try {
      const html = fs.readFileSync(INDEX_FILE, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : html);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(req.method === 'HEAD' ? undefined : `Error loading index.html: ${err.message}`);
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/sessions') {
    try {
      const payload = await buildSessionsPayload();
      sendJson(res, 200, payload);
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && pathname.startsWith('/api/sessions/') && pathname.endsWith('/open')) {
    const rawId = pathname.slice('/api/sessions/'.length, -'/open'.length);
    const sessionId = decodeURIComponent(rawId).trim();
    // Must not start with '-': the id is passed to `claude --resume` and must never parse as a flag
    if (!sessionId || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(sessionId)) {
      sendJson(res, 400, { error: 'Invalid session_id' });
      return;
    }

    try {
      const payload = await buildSessionsPayload();
      const match = payload.sessions.find((s) => s.session_id === sessionId);
      const candidateCwd = match && match.cwd ? match.cwd : os.homedir();
      const targetCwd = fs.existsSync(candidateCwd) ? candidateCwd : os.homedir();

      if (IS_WINDOWS) {
        if (match && match.active) {
          // Windows Terminal tabs carry the session title (e.g. "✳ <title>"), same matching as the Ghostty AppleScript
          const { stdout } = match.session_name
            ? await execFileAsync(
                'powershell.exe',
                ['-NoProfile', '-NonInteractive', '-Command', WT_FOCUS_SCRIPT],
                { timeout: 8000, env: { ...process.env, CLAUDE_SESSION_NAME: match.session_name } }
              )
            : { stdout: '' };
          const focused = stdout.trim() === 'focused';
          sendJson(res, 200, {
            ok: true,
            action: focused ? 'focused' : 'active',
            // shortcut: only Windows Terminal tabs are searched; sessions in VS Code or other terminals are not focusable
            message: focused ? 'Enfocando en Windows Terminal...' : 'La sesión está abierta, pero no encontré su pestaña en Windows Terminal',
            session_id: sessionId,
            cwd: targetCwd,
          });
          return;
        }
        // -w 0 = new tab in the most recent Windows Terminal window (creates one if none)
        await execFileAsync('wt.exe', ['-w', '0', 'new-tab', '-d', targetCwd, 'claude', '--resume', sessionId], { timeout: 5000 });
        sendJson(res, 200, { ok: true, action: 'opened', message: 'Abriendo en Windows Terminal...', session_id: sessionId, cwd: targetCwd });
        return;
      }

      const sessionName = match && match.session_name ? match.session_name : '';
      const cmdStr = `${path.join(__dirname, 'open-session.sh')} ${sessionId}`;
      const appleScript = [
        'on run argv',
        '  set targetCwd to item 1 of argv',
        '  set cmdStr to item 2 of argv',
        '  set sessionName to item 3 of argv',
        '  tell application "Ghostty"',
        '    activate',
        '    if sessionName is not "" then',
        '      repeat with w in windows',
        '        repeat with t in tabs of w',
        '          set tabTitle to ""',
        '          try',
        '            set tabTitle to name of t',
        '          end try',
        '          repeat with trm in terminals of t',
        '            set termTitle to ""',
        '            try',
        '              set termTitle to name of trm',
        '            end try',
        '            if (tabTitle contains sessionName) or (termTitle contains sessionName) then',
        '              select tab t',
        '              activate window w',
        '              focus trm',
        '              return "focused"',
        '            end if',
        '          end repeat',
        '          if tabTitle contains sessionName then',
        '            select tab t',
        '            activate window w',
        '            return "focused"',
        '          end if',
        '        end repeat',
        '      end repeat',
        '    end if',
        '    set cfg to new surface configuration',
        '    set initial working directory of cfg to targetCwd',
        '    set command of cfg to cmdStr',
        '    set wait after command of cfg to false',
        '    if (count of windows) > 0 then',
        '      new tab in front window with configuration cfg',
        '    else',
        '      new window with configuration cfg',
        '    end if',
        '    return "opened"',
        '  end tell',
        'end run',
      ].join('\n');

      const { stdout } = await execFileAsync(
        '/usr/bin/osascript',
        ['-e', appleScript, targetCwd, cmdStr, sessionName],
        { timeout: 5000 }
      );

      const action = (stdout || '').trim() || 'opened';
      sendJson(res, 200, { ok: true, action, session_id: sessionId, cwd: targetCwd });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (req.method === 'PATCH' && pathname.startsWith('/api/sessions/') && pathname.endsWith('/note')) {
    const rawId = pathname.slice('/api/sessions/'.length, -'/note'.length);
    const sessionId = decodeURIComponent(rawId).trim();
    if (!sessionId || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
      sendJson(res, 400, { error: 'Invalid session_id' });
      return;
    }

    try {
      const body = await readJsonBody(req, 65536);
      const notes = readNotes();
      const existing = notes[sessionId] || {};

      const hasNote = Object.prototype.hasOwnProperty.call(body, 'note');
      const hasTags = Object.prototype.hasOwnProperty.call(body, 'tags');

      const rawNote = hasNote
        ? (typeof body.note === 'string' ? body.note.replace(/\r\n/g, '\n') : '')
        : (typeof existing.text === 'string' ? existing.text : '');
      const text = rawNote.slice(0, 20000);
      const finalText = text.trim() === '' ? '' : text;

      const tags = hasTags
        ? normalizeTags(body.tags)
        : (Array.isArray(existing.tags) ? normalizeTags(existing.tags) : []);

      let updatedAt = null;
      if (finalText === '' && tags.length === 0) {
        delete notes[sessionId];
      } else {
        updatedAt = new Date().toISOString();
        notes[sessionId] = {
          text: finalText,
          tags,
          updated_at: updatedAt,
        };
      }

      writeNotesAtomic(notes);
      sendJson(res, 200, {
        ok: true,
        session_id: sessionId,
        note: finalText,
        tags,
        note_updated_at: updatedAt,
      });
    } catch (err) {
      const status = err.message === 'Invalid JSON body' || err.message === 'Request body too large' ? 400 : 500;
      sendJson(res, status, { error: err.message });
    }
    return;
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/sessions/')) {
    const rawId = pathname.slice('/api/sessions/'.length);
    const sessionId = decodeURIComponent(rawId).trim();
    if (!sessionId) {
      sendJson(res, 400, { error: 'Missing session_id' });
      return;
    }

    try {
      const db = readDb();
      const existed = Object.prototype.hasOwnProperty.call(db, sessionId);
      if (existed) {
        delete db[sessionId];
        writeDbAtomic(db);
      }
      sendJson(res, 200, { ok: true, deleted: sessionId, existed });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/health') {
    sendJson(res, 200, { ok: true, port: PORT });
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, HOST, () => {
  console.log(`Claude Session Dashboard running at http://${HOST}:${PORT}`);
});
