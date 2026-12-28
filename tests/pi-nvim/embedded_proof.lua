local uv = vim.uv or vim.loop

local function required_env(name)
  local value = os.getenv(name)
  if not value or value == "" then error("missing env " .. name) end
  return value
end

local outdir = required_env("PROOF_OUT")
local runtime_dir = required_env("PROOF_RUNTIME")
local runtime_agent = required_env("PROOF_RUNTIME_AGENT")
local project = required_env("PROOF_PROJECT")
local proof_ext = required_env("PROOF_EXT")
local proof_fixture = required_env("PROOF_FIXTURE")
local child_probe = required_env("PROOF_CHILD_PROBE")
local python_bin = required_env("PROOF_PYTHON")
local pi_bin = required_env("PROOF_PI_BIN")
local model_name = required_env("PROOF_MODEL")
local trace_path = outdir .. "/proof-trace.jsonl"
local driver_log = outdir .. "/driver.log"

vim.fn.mkdir(outdir, "p")
os.remove(driver_log)
os.remove(trace_path)

local function log(entry)
  entry.t = os.date("!%Y-%m-%dT%H:%M:%SZ")
  vim.fn.writefile({ vim.json.encode(entry) }, driver_log, "a")
end

local function write_json_file(path, obj)
  vim.fn.writefile({ vim.json.encode(obj) }, path)
end

local function assertv(condition, message)
  if not condition then error("assert failed: " .. tostring(message), 2) end
end

local function make_private_dir(path)
  vim.fn.mkdir(path, "p")
  uv.fs_chmod(path, 448)
end

local function job_alive(job)
  if not job or job <= 0 then return false end
  local ok, pid = pcall(vim.fn.jobpid, job)
  return ok and type(pid) == "number" and pid > 0
end

local function stop_job(job)
  if job_alive(job) then
    pcall(vim.fn.jobstop, job)
    vim.wait(1500, function() return not job_alive(job) end, 20)
  end
end

local function read_lines(path)
  local ok, lines = pcall(vim.fn.readfile, path)
  if not ok then return nil end
  return lines
end

local function wait_trace(path, predicate, timeout, label)
  local found = nil
  local ok = vim.wait(timeout or 5000, function()
    local lines = read_lines(path)
    if not lines then return false end
    for _, line in ipairs(lines) do
      if line ~= "" then
        local decoded_ok, obj = pcall(vim.json.decode, line)
        if decoded_ok and type(obj) == "table" and predicate(obj) then
          found = obj
          return true
        end
      end
    end
    return false
  end, 30)
  if not ok or not found then
    error("timeout waiting for trace " .. (label or "event") .. " in " .. path, 2)
  end
  return found
end

local function base_env()
  local xdg_root = runtime_dir .. "/xdg"
  for _, sub in ipairs({ "config", "cache", "data", "state" }) do
    make_private_dir(xdg_root .. "/" .. sub)
  end
  return {
    PATH = vim.env.PATH or "/usr/bin:/bin",
    HOME = vim.env.HOME or "",
    USER = vim.env.USER or "",
    LANG = vim.env.LANG or "C.UTF-8",
    TERM = "xterm-256color",
    COLORTERM = "truecolor",
    TMUX = "",
    TMUX_PANE = "",
    PI_CODING_AGENT_DIR = runtime_agent,
    XDG_CONFIG_HOME = xdg_root .. "/config",
    XDG_CACHE_HOME = xdg_root .. "/cache",
    XDG_DATA_HOME = xdg_root .. "/data",
    XDG_STATE_HOME = xdg_root .. "/state",
  }
end

local function new_client()
  local c = { msgs = {}, lines = { "" }, eof = false, chan = 0 }

  local function handle_data(chan, data, name)
    if type(data) ~= "table" then return end
    if #data == 1 and data[1] == "" then
      c.eof = true
      return
    end
    c.lines[#c.lines] = c.lines[#c.lines] .. (data[1] or "")
    for i = 2, #data do
      table.insert(c.lines, data[i] or "")
    end
    while #c.lines >= 2 do
      local line = table.remove(c.lines, 1)
      if line ~= "" then
        local ok, decoded = pcall(vim.json.decode, line)
        if ok and type(decoded) == "table" then
          table.insert(c.msgs, decoded)
        else
          log({ event = "client_bad_json", line = line })
        end
      end
    end
  end

  function c.connect(path, timeout_ms)
    local deadline = uv.now() + (timeout_ms or 5000)
    while uv.now() < deadline do
      local chan = vim.fn.sockconnect("pipe", path, { rpc = false, on_data = handle_data })
      if chan and chan > 0 then
        c.chan = chan
        c.eof = false
        return true
      end
      vim.wait(40)
    end
    return false
  end

  function c.send(obj)
    if not c.chan or c.chan <= 0 then return false end
    local ok, written = pcall(vim.fn.chansend, c.chan, vim.json.encode(obj) .. "\n")
    return ok and written and written > 0
  end

  function c.wait_for(predicate, timeout_ms, label)
    local found = nil
    local ok = vim.wait(timeout_ms or 5000, function()
      found = nil
      for _, msg in ipairs(c.msgs) do
        if predicate(msg) then
          found = msg
        end
      end
      if found then return true end
      return c.eof
    end, 25)
    if not found then
      error("timeout or closed waiting for " .. (label or "message") .. " (eof=" .. tostring(c.eof) .. ")", 2)
    end
    return found
  end

  function c.close()
    if c.chan and c.chan > 0 then
      pcall(vim.fn.chanclose, c.chan)
      c.chan = 0
    end
  end

  return c
end

local function wait_snapshot(client, min_seq, predicate, timeout_ms, label, inclusive)
  local matched = nil
  local ok = vim.wait(timeout_ms or 5000, function()
    matched = nil
    for _, msg in ipairs(client.msgs) do
      if msg.type == "snapshot" then
        local seq = msg.seq or 0
        local after = seq > (min_seq or 0) or (inclusive == true and seq == (min_seq or 0))
        if after and (not predicate or predicate(msg)) then
          matched = msg
          break
        end
      end
    end
    if matched then return true end
    return client.eof
  end, 30)
  if not matched then
    error("timeout or closed waiting for snapshot " .. (label or "") .. " (eof=" .. tostring(client.eof) .. ")", 2)
  end
  return matched
end

local function find_entry_by_text(snapshot, text)
  for _, entry in ipairs(snapshot.entries or {}) do
    if entry.text == text then return entry end
  end
  return nil
end

local function count_entries_by_text(snapshot, text)
  local n = 0
  for _, entry in ipairs(snapshot.entries or {}) do
    if entry.text == text then n = n + 1 end
  end
  return n
end

local function find_assistant_entry(snapshot)
  for _, entry in ipairs(snapshot.entries or {}) do
    if entry.role == "assistant" and type(entry.text) == "string" and entry.text ~= "" then
      return entry
    end
  end
  return nil
end

local term_job = nil
local term_buf = nil
local main_exited = false
local main_exit_code = nil
local child_jobs = {}

local function job_send(keys)
  if not term_job then return end
  vim.fn.chansend(term_job, keys)
end

local function screen_text()
  if not (term_buf and vim.api.nvim_buf_is_valid(term_buf)) then return "" end
  return table.concat(vim.api.nvim_buf_get_lines(term_buf, 0, -1, false), "\n")
end

local function screen_contains(pattern)
  return string.find(screen_text(), pattern, 1, true) ~= nil
end

local function wait_screen(pattern, timeout_ms)
  return vim.wait(timeout_ms or 5000, function()
    return screen_contains(pattern)
  end, 30)
end

local function snapshot_screen(label)
  if not (term_buf and vim.api.nvim_buf_is_valid(term_buf)) then return end
  vim.fn.writefile(vim.api.nvim_buf_get_lines(term_buf, 0, -1, false), outdir .. "/" .. label .. ".txt")
end

local function wait_idle_snapshot(client, min_seq, timeout_ms, label)
  return wait_snapshot(client, min_seq, function(snapshot)
    return snapshot.working == false
  end, timeout_ms or 10000, label or "idle snapshot", true)
end

local function run_child_mode(name, mode_args, expected_mode, expected_has_ui)
  local dir = runtime_dir .. "/child-" .. name
  make_private_dir(dir)
  local sessions = dir .. "/sessions"
  make_private_dir(sessions)
  local socket_path = dir .. "/child.sock"
  local trace = outdir .. "/child-" .. name .. "-trace.jsonl"
  os.remove(trace)
  local env = base_env()
  env.PI_NVIM_SOCKET = socket_path
  env.PI_NVIM_TOKEN = token
  env.PI_NVIM_PID = tostring(vim.fn.getpid())
  env.PI_PROOF_TRACE = trace
  env.PI_CODING_AGENT_SESSION_DIR = sessions
  env.HTTP_PROXY = "http://127.0.0.1:1"
  env.HTTPS_PROXY = "http://127.0.0.1:1"
  env.NO_PROXY = ""
  local argv = {
    pi_bin,
    "--agent-dir", runtime_agent,
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-approve",
    "--no-mcp",
    "--offline",
    "--model", model_name,
    "-e", proof_ext,
    "-e", proof_fixture,
  }
  for _, arg in ipairs(mode_args) do table.insert(argv, arg) end
  local opts = {
    cwd = project,
    env = env,
    on_stdout = function() end,
    on_stderr = function() end,
  }
  if name == "rpc" then opts.stdin = "pipe" end
  local job = vim.fn.jobstart(argv, opts)
  assertv(job > 0, "failed to start child mode " .. name)
  table.insert(child_jobs, job)
  if name == "rpc" then
    vim.wait(150)
    pcall(vim.fn.chansend, job, vim.json.encode({ id = 'probe', type = 'get_state' }) .. string.char(10))
  end
  local session_event = wait_trace(trace, function(obj)
    return obj.event == "session_start"
  end, 7000, "child " .. name .. " session_start")
  vim.wait(250)
  local socket_created = uv.fs_stat(socket_path) ~= nil
  log({
    event = "child_mode_probe",
    name = name,
    mode = session_event.mode,
    hasUI = session_event.hasUI,
    reason = session_event.reason,
    socket_created = socket_created,
    pid = session_event.pid,
    parent_pid = session_event.ppid,
  })
  assertv(not socket_created, "child " .. name .. " created pi-nvim socket")
  assertv(session_event.mode == expected_mode, "child " .. name .. " mode was " .. tostring(session_event.mode))
  assertv(session_event.hasUI == expected_has_ui, "child " .. name .. " hasUI was " .. tostring(session_event.hasUI))
  stop_job(job)
  assertv(uv.fs_stat(socket_path) == nil, "child " .. name .. " socket appeared during cleanup")
end

local function run_child_tui_probe()
  local dir = runtime_dir .. "/child-tui"
  make_private_dir(dir)
  local xdg = dir .. "/xdg"
  make_private_dir(xdg)
  for _, sub in ipairs({ "config", "cache", "data", "state" }) do
    make_private_dir(xdg .. "/" .. sub)
  end
  local sessions = dir .. "/sessions"
  make_private_dir(sessions)
  local socket_path = dir .. "/child.sock"
  local trace = outdir .. "/child-tui-trace.jsonl"
  os.remove(trace)
  local raw = vim.fn.system({
    python_bin,
    child_probe,
    "--pi-bin", pi_bin,
    "--agent-dir", runtime_agent,
    "--cwd", project,
    "--extension", proof_ext,
    "--fixture", proof_fixture,
    "--trace", trace,
    "--model", model_name,
    "--socket", socket_path,
    "--token", token,
    "--nvim-pid", tostring(vim.fn.getpid()),
    "--xdg-root", xdg,
    "--wait-seconds", "3.0",
  })
  local status = vim.v.shell_error
  local ok, result = pcall(vim.json.decode, raw)
  log({
    event = "child_tui_probe",
    status = status,
    result = ok and result or nil,
    raw = not ok and raw or nil,
  })
  assertv(ok and type(result) == "table", "child TUI probe did not return JSON")
  assertv(status == 0 and result.ok == true, "child TUI probe failed")
  assertv(result.socket_created == false, "child TUI created socket")
  assertv(result.trace_seen == true, "child TUI did not log session_start")
  local session_event = wait_trace(trace, function(obj)
    return obj.event == "session_start"
  end, 2000, "child TUI session_start")
  assertv(session_event.mode == "tui", "child TUI mode was " .. tostring(session_event.mode))
  assertv(session_event.hasUI == true, "child TUI hasUI was " .. tostring(session_event.hasUI))
  assertv(uv.fs_stat(socket_path) == nil, "child TUI socket was created")
end

local function main()
  assertv(uv.fs_stat(runtime_dir) ~= nil, "runtime dir missing")
  assertv((uv.fs_stat(runtime_dir).mode % 512) == 448, "runtime dir must be 0700")

  local token = vim.fn.sha256(
    tostring(os.time()) .. tostring(vim.fn.getpid()) .. tostring(math.random(1, 1000000000)) .. tostring({})
  )
  assertv(type(token) == "string" and #token == 64, "bad token generation")
  local socket_path = runtime_dir .. "/pi.sock"
  os.remove(socket_path)

  local env = base_env()
  env.PI_NVIM_SOCKET = socket_path
  env.PI_NVIM_TOKEN = token
  env.PI_NVIM_PID = tostring(vim.fn.getpid())
  env.PI_PROOF_TRACE = trace_path

  local argv = {
    pi_bin,
    "--agent-dir", runtime_agent,
    "--tui-mode", "fullscreen",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--no-approve",
    "--no-mcp",
    "--offline",
    "--model", model_name,
    "-e", proof_ext,
    "-e", proof_fixture,
  }

  vim.o.columns = 110
  vim.o.lines = 34
  vim.cmd("enew")
  term_buf = vim.api.nvim_get_current_buf()
  term_job = vim.fn.jobstart(argv, {
    term = true,
    cwd = project,
    env = env,
    on_exit = function(job, code, event)
      main_exited = true
      main_exit_code = code
      log({ event = "pi_exit", job = job, code = code, reason = event })
    end,
  })
  assertv(term_job > 0, "failed to launch embedded Pi TUI")
  pcall(function() vim.bo[term_buf].buflisted = false end)
  log({
    event = "launch",
    argv = argv,
    pid = vim.fn.jobpid(term_job),
    nvim_pid = vim.fn.getpid(),
    socket = socket_path,
  })

  assertv(vim.wait(15000, function() return uv.fs_stat(socket_path) ~= nil end, 30), "pi-nvim socket did not appear")
  local sock_stat = uv.fs_stat(socket_path)
  assertv(sock_stat and sock_stat.type == "socket", "pi-nvim path is not a socket")
  assertv((sock_stat.mode % 512) == 384, "socket mode is not 0600: " .. tostring(sock_stat.mode % 512))
  log({ event = "socket_ready", mode = sock_stat.mode % 512, type = sock_stat.type })
  assertv(vim.wait(8000, function() return read_lines(trace_path) ~= nil end, 30), "fixture trace missing")
  local main_start = wait_trace(trace_path, function(obj)
    return obj.event == "session_start" and obj.reason == "startup"
  end, 5000, "main session_start")
  assertv(main_start.mode == "tui" and main_start.hasUI == true, "main session not TUI")
  log({ event = "main_session_start", mode = main_start.mode, hasUI = main_start.hasUI, sessionId = main_start.sessionId })

  local client = new_client()
  assertv(client.connect(socket_path, 5000), "main client could not connect")
  assertv(client.send({ type = "hello", token = token }), "hello send failed")
  local initial = wait_snapshot(client, 0, nil, 8000, "initial snapshot")
  write_json_file(outdir .. "/01-initial-snapshot.json", initial)
  log({
    event = "initial_snapshot",
    generation = initial.generation,
    sessionId = initial.sessionId,
    position = initial.position,
    seq = initial.seq,
    entries = #(initial.entries or {}),
    model = initial.model,
    working = initial.working,
    queued = initial.queued,
    needsInput = initial.needsInput,
  })
  assertv(type(initial.generation) == "string" and #initial.generation > 0, "missing generation")
  assertv(type(initial.sessionId) == "string" and #initial.sessionId > 0, "missing sessionId")
  assertv(initial.position == main_start.leafId, "initial position should match session leaf: " .. tostring(initial.position) .. " vs " .. tostring(main_start.leafId))
  assertv(initial.model == model_name, "initial model mismatch: " .. tostring(initial.model))
  assertv(initial.working == false, "initially not working")
  assertv(type(initial.queued) == "number", "queued must be number")
  assertv(initial.needsInput == false, "initially no dialog")
  assertv(#(initial.entries or {}) == 0, "initial entries should be empty")
  local last_seq = initial.seq

  -- Submit a draft from the Markdown/editor client and observe committed entries.
  local req1 = "proof-req-1"
  local prompt1 = "Proof prompt from Markdown: reply with OK only."
  client.send({
    type = "submit",
    requestId = req1,
    generation = initial.generation,
    sessionId = initial.sessionId,
    text = prompt1,
  })
  local forwarded = client.wait_for(function(msg)
    return msg.type == "forwarded" and msg.requestId == req1
  end, 5000, "forwarded")
  assertv(forwarded.generation == initial.generation and forwarded.sessionId == initial.sessionId, "forwarded identity mismatch")
  log({ event = "forwarded", requestId = req1 })

  local user_snap = wait_snapshot(client, last_seq, function(snapshot)
    return find_entry_by_text(snapshot, prompt1) ~= nil
  end, 20000, "committed user entry")
  last_seq = user_snap.seq
  local user_entry = find_entry_by_text(user_snap, prompt1)
  assertv(user_entry and user_entry.role == "user", "user entry missing")
  assertv(user_entry.requestId == req1, "user entry requestId was " .. tostring(user_entry.requestId))
  assertv(count_entries_by_text(user_snap, prompt1) == 1, "user entry duplicated")
  write_json_file(outdir .. "/02-user-snapshot.json", user_snap)
  log({ event = "user_entry_observed", entry = user_entry, seq = user_snap.seq, working = user_snap.working })

  local reply_timeout = tonumber(os.getenv("PROOF_REPLY_TIMEOUT_MS") or "25000")
  local ok_reply, reply_snap = pcall(wait_snapshot, client, last_seq, function(snapshot)
    return find_assistant_entry(snapshot) ~= nil
  end, reply_timeout, "assistant reply", true)
  local assistant_entry = nil
  if ok_reply then
    last_seq = reply_snap.seq
    assistant_entry = find_assistant_entry(reply_snap)
    write_json_file(outdir .. "/03-reply-snapshot.json", reply_snap)
    log({ event = "assistant_reply_observed", entry = assistant_entry, seq = reply_snap.seq })
  else
    log({ event = "assistant_reply_not_observed", error = tostring(reply_snap) })
  end

  local ok_idle, idle_snap = pcall(wait_idle_snapshot, client, last_seq, 10000, "idle after reply")
  if not ok_idle then
    log({ event = "abort_requested", reason = "reply/idle timeout" })
    job_send("\x1b")
    ok_idle, idle_snap = pcall(wait_idle_snapshot, client, last_seq, 8000, "idle after abort")
    if not ok_idle then
      job_send("\x03")
      ok_idle, idle_snap = pcall(wait_idle_snapshot, client, last_seq, 5000, "idle after ctrl-c")
    end
  end
  assertv(ok_idle, "Pi did not become idle: " .. tostring(idle_snap))
  last_seq = idle_snap.seq
  write_json_file(outdir .. "/04-idle-snapshot.json", idle_snap)
  log({
    event = "idle_observed",
    seq = idle_snap.seq,
    working = idle_snap.working,
    queued = idle_snap.queued,
    entries = #(idle_snap.entries or {}),
    assistant_seen = assistant_entry ~= nil,
  })
  assertv(idle_snap.working == false, "idle snapshot still working")
  assertv(count_entries_by_text(idle_snap, prompt1) == 1, "user entry count changed after settle")

  -- Dialog: needsInput blocks submit and no text reaches the native dialog.
  job_send("/proof-dialog")
  vim.wait(100)
  job_send("\r")
  local open_snap = wait_snapshot(client, last_seq, function(snapshot)
    return snapshot.needsInput == true
  end, 8000, "dialog needsInput")
  last_seq = open_snap.seq
  local dialog_visible = wait_screen("Proof dialog", 4000)
  snapshot_screen("05-dialog-open")
  log({ event = "dialog_needs_input", visible = dialog_visible, seq = open_snap.seq })
  assertv(dialog_visible, "dialog screen title not visible")
  local dialog_prompt = wait_trace(trace_path, function(obj)
    return obj.event == "ui_prompt_start"
  end, 3000, "ui_prompt_start")
  log({ event = "dialog_prompt_event", kind = dialog_prompt.kind, title = dialog_prompt.title })

  local req_dialog = "proof-dialog-blocked"
  local dialog_draft = "DIALOG-LEAK-CHECK"
  client.send({
    type = "submit",
    requestId = req_dialog,
    generation = open_snap.generation,
    sessionId = open_snap.sessionId,
    text = dialog_draft,
  })
  local dialog_rejected = client.wait_for(function(msg)
    return msg.type == "rejected" and msg.requestId == req_dialog
  end, 4000, "dialog rejected")
  assertv(dialog_rejected.reason == "needs_input", "expected needs_input, got " .. tostring(dialog_rejected.reason))
  vim.wait(250)
  local leaked_entry = false
  for i = #client.msgs, 1, -1 do
    local msg = client.msgs[i]
    if msg.type == "snapshot" then
      if find_entry_by_text(msg, dialog_draft) then leaked_entry = true end
      break
    end
  end
  assertv(not leaked_entry, "dialog draft became a user entry")
  assertv(not screen_contains(dialog_draft), "dialog draft appeared in terminal screen")
  log({ event = "dialog_submit_rejected", reason = dialog_rejected.reason })

  job_send("\x1b")
  local closed_snap = wait_snapshot(client, last_seq, function(snapshot)
    return snapshot.needsInput == false
  end, 8000, "dialog closed")
  last_seq = closed_snap.seq
  local dialog_end = wait_trace(trace_path, function(obj)
    return obj.event == "ui_prompt_end"
  end, 3000, "ui_prompt_end")
  log({ event = "dialog_closed", seq = closed_snap.seq, prompt_end = dialog_end.event ~= nil })
  snapshot_screen("06-dialog-closed")

  -- Reload: old listener closes, reconnect sees a fresh generation and history.
  local old_generation = closed_snap.generation
  local old_session = closed_snap.sessionId
  job_send("/reload")
  vim.wait(100)
  job_send("\r")
  local eof_ok = vim.wait(12000, function() return client.eof end, 30)
  log({ event = "reload_old_channel_closed", ok = eof_ok })
  client.close()

  local reload_client = new_client()
  assertv(reload_client.connect(socket_path, 15000), "reload reconnect failed")
  assertv(reload_client.send({ type = "hello", token = token }), "reload hello failed")
  local reload_snap = wait_snapshot(reload_client, 0, nil, 10000, "reload snapshot")
  write_json_file(outdir .. "/07-reload-snapshot.json", reload_snap)
  log({
    event = "reload_snapshot",
    generation = reload_snap.generation,
    sessionId = reload_snap.sessionId,
    seq = reload_snap.seq,
    entries = #(reload_snap.entries or {}),
    position = reload_snap.position,
  })
  assertv(reload_snap.generation ~= old_generation, "reload did not rotate generation")
  assertv(reload_snap.sessionId == old_session, "reload changed sessionId")
  assertv(reload_snap.seq == 1, "reload sequence did not restart at 1")
  assertv(count_entries_by_text(reload_snap, prompt1) == 1, "reload lost or duplicated prior user entry")
  local reload_trace = wait_trace(trace_path, function(obj)
    return obj.event == "session_start" and obj.reason == "reload"
  end, 5000, "reload session_start")
  local shutdown_trace = wait_trace(trace_path, function(obj)
    return obj.event == "session_shutdown" and obj.reason == "reload"
  end, 5000, "reload session_shutdown")
  log({ event = "reload_trace", session_start_reason = reload_trace.reason, session_shutdown_reason = shutdown_trace.reason })

  reload_client.send({
    type = "submit",
    requestId = "proof-stale-after-reload",
    generation = old_generation,
    sessionId = old_session,
    text = "stale generation",
  })
  local stale_rejected = reload_client.wait_for(function(msg)
    return msg.type == "rejected" and msg.requestId == "proof-stale-after-reload"
  end, 4000, "stale after reload")
  assertv(stale_rejected.reason == "stale_generation", "expected stale_generation, got " .. tostring(stale_rejected.reason))
  log({ event = "reload_stale_submit_rejected", reason = stale_rejected.reason })
  reload_client.send({ type = "sync" })
  local sync_snap = wait_snapshot(reload_client, reload_snap.seq, nil, 5000, "sync after reload")
  assertv(sync_snap.generation == reload_snap.generation, "sync generation changed")
  log({ event = "reload_sync", seq = sync_snap.seq })
  client = reload_client

  -- Child exclusion with the actual embedded Pi runtime.
  run_child_mode("json", { "--mode", "json", "probe" }, "json", false)
  run_child_mode("rpc", { "--mode", "rpc" }, "rpc", true)
  run_child_mode("print", { "-p", "probe" }, "print", false)
  run_child_tui_probe()

  -- Cleanup: close channel, quit Pi cleanly, verify socket removal.
  client.close()
  job_send("\x04")
  local exited_ok = vim.wait(8000, function() return main_exited end, 30)
  if not exited_ok then
    log({ event = "quit_timeout", action = "jobstop" })
    stop_job(term_job)
  end
  local socket_gone = vim.wait(3000, function() return uv.fs_stat(socket_path) == nil end, 30)
  log({ event = "cleanup", exited = exited_ok, exit_code = main_exit_code, socket_gone = socket_gone })
  assertv(socket_gone, "pi-nvim socket remained after exit")
  snapshot_screen("08-exit")
end

local ok, err = xpcall(main, debug.traceback)
if not ok then
  log({ event = "driver_error", error = tostring(err) })
  local jobs_to_stop = {}
  if term_job then table.insert(jobs_to_stop, term_job) end
  for _, job in ipairs(child_jobs) do table.insert(jobs_to_stop, job) end
  for _, job in ipairs(jobs_to_stop) do
    if job then pcall(stop_job, job) end
  end
  vim.cmd("cquit 1")
else
  log({ event = "result", ok = true })
  vim.cmd("qa!")
end
