/**
 * Generates the zsh script that relaunches DSH with a local DevTools
 * debugging port (pure function, unit-testable).
 *
 * Constraints and evidence (measured on macOS):
 * - the debugging port can only open when the Electron app starts, so the
 *   auto-bridge has to relaunch the app once;
 * - executing the app binary directly with `--remote-debugging-port` is the
 *   most reliable way (`open --args` is ignored while the app has not fully exited);
 * - wait until the main process and the Host child process have both exited and
 *   Chromium's singleton lock is released, or the new instance exits at once;
 * - verify the port after launch, retry a bounded number of times;
 * - always fall back to a normal DSH launch so the user is never left without
 *   the application.
 *
 * The script writes its outcome to `resultFile` (JSON: outcome/at/port/detail)
 * so the next startup can decide whether to retry.
 */

/** Maximum launch attempts. */
export const RELAUNCH_MAX_ATTEMPTS = 3

/** Parameters the relaunch script is generated from. */
export interface RelaunchScriptInput {
  readonly appBundle: string
  readonly executableName: string
  readonly port: number
  readonly logFile: string
  readonly resultFile: string
}

/** Quote one value for the zsh script without allowing expansion. */
function shellQuote(value: string): string {
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

/** Quote one value as an AppleScript string literal. */
function appleScriptQuote(value: string): string {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * @param input - app, port, log and result file paths
 * @returns zsh script source
 */
export function buildRelaunchScript({
  appBundle,
  executableName,
  port,
  logFile,
  resultFile,
}: RelaunchScriptInput): string {
  const appBin = `${appBundle}/Contents/MacOS/${executableName}`
  const quitCommand = `quit app ${appleScriptQuote(executableName)}`
  const lines = [
    '#!/bin/zsh',
    '# dsh-plugins-plus browser-cookie-plus 自动桥接：以带本机 DevTools 调试端口的方式重启 DSH。',
    '# 端口只监听 127.0.0.1；若最终失败，回退为正常启动 DSH，保证应用可用。',
    `APP_BUNDLE=${shellQuote(appBundle)}`,
    `APP_BIN=${shellQuote(appBin)}`,
    `PORT=${shellQuote(String(port))}`,
    `LOG=${shellQuote(logFile)}`,
    `RESULT=${shellQuote(resultFile)}`,
    `MAX_ATTEMPTS=${RELAUNCH_MAX_ATTEMPTS}`,
    'mkdir -p "$(dirname "$LOG")" "$(dirname "$RESULT")" 2>/dev/null',
    'exec >>"$LOG" 2>&1',
    'stamp() { date \'+%F %T\'; }',
    'echo "==================== $(stamp) auto bridge (port $PORT) ===================="',
    'bridge_up() { local v; v=$(curl -fsS --max-time 2 "http://127.0.0.1:$PORT/json/version" 2>/dev/null) || return 1; [[ "$v" == *"Electron/"* ]] || return 1; curl -fsS --max-time 2 "http://127.0.0.1:$PORT/json/list" 2>/dev/null | grep -q "dsh-app://" }',
    'write_result() { printf \'{"outcome":"%s","at":%s,"port":%s,"detail":"%s"}\\n\' "$1" "$(date +%s)" "$PORT" "${2:-}" > "$RESULT" 2>/dev/null || true; }',
    'port_in_use() { lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; }',
    '# 只认主进程：命令行以 APP_BIN 开头、且不带 expose-internals（Host 子进程用同一二进制冒充）。',
    'main_pids() {',
    '  ps -ax -o pid=,command= 2>/dev/null | while read -r pid cmd; do',
    '    case "$cmd" in',
    '      "$APP_BIN"*)',
    '        case "$cmd" in *expose-internals*) continue;; esac',
    '        echo "$pid"',
    '        ;;',
    '    esac',
    '  done',
    '}',
    'host_pids() {',
    '  ps -ax -o pid=,command= 2>/dev/null | while read -r pid cmd; do',
    '    case "$cmd" in',
    '      "$APP_BIN"*)',
    '        case "$cmd" in *expose-internals*) echo "$pid";; esac',
    '        ;;',
    '    esac',
    '  done',
    '}',
    'wait_gone() { # $1 进程集合函数名，$2 轮数（每轮 0.5s）',
    '  local fn="$1" cycles="$2" i=0',
    '  while [ "$i" -lt "$cycles" ]; do',
    '    [ -z "$($fn)" ] && return 0',
    '    sleep 0.5',
    '    i=$((i + 1))',
    '  done',
    '  [ -z "$($fn)" ]',
    '}',
    'kill_set() { # $1 进程集合函数名，$2 信号',
    '  local fn="$1" sig="$2" pid',
    '  for pid in $($fn); do kill -"$sig" "$pid" 2>/dev/null; done',
    '}',
    'quit_dsh() {',
    '  osascript -e ' + shellQuote(quitCommand) + ' 2>/dev/null',
    '  wait_gone main_pids 40 || kill_set main_pids TERM',
    '  wait_gone main_pids 10 || kill_set main_pids KILL',
    '  # Host 子进程也要退出：否则新实例启动时 profile 锁未释放',
    '  wait_gone host_pids 20 || kill_set host_pids TERM',
    '  wait_gone host_pids 10 || kill_set host_pids KILL',
    '  [ -z "$(main_pids)" ] && [ -z "$(host_pids)" ]',
    '}',
    'wait_port_free() {',
    '  local i=0',
    '  while [ "$i" -lt 20 ]; do',
    '    port_in_use || return 0',
    '    sleep 0.5',
    '    i=$((i + 1))',
    '  done',
    '  ! port_in_use',
    '}',
    'launch_once() {',
    '  echo "[$(stamp)] launch: $APP_BIN --remote-debugging-port=$PORT"',
    '  nohup env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS "$APP_BIN" --remote-debugging-port="$PORT" >>"$LOG" 2>&1 &',
    '  local lpid=$! i=0',
    '  while [ "$i" -lt 60 ]; do',
    '    if bridge_up; then return 0; fi',
    '    kill -0 "$lpid" 2>/dev/null || return 2',
    '    sleep 0.5',
    '    i=$((i + 1))',
    '  done',
    '  return 1',
    '}',
    'echo "[$(stamp)] quit DSH"',
    'if ! quit_dsh; then',
    '  echo "[$(stamp)] WARN: DSH 未能完全退出，跳过本次自动重启（避免双实例），保持现状"',
    '  write_result failed quit-blocked',
    '  exit 1',
    'fi',
    'wait_port_free || echo "[$(stamp)] WARN: port $PORT 仍被占用，继续尝试"',
    'sleep 2',
    'attempt=1',
    'while [ "$attempt" -le "$MAX_ATTEMPTS" ]; do',
    '  echo "[$(stamp)] attempt $attempt/$MAX_ATTEMPTS"',
    '  launch_once',
    '  rc=$?',
    '  if [ "$rc" -eq 0 ]; then',
    '    echo "[$(stamp)] OK: bridge up on port $PORT"',
    '    write_result ok "launched-${attempt}"',
    '    exit 0',
    '  fi',
    '  echo "[$(stamp)] attempt $attempt failed (code $rc)"',
    '  if [ "$rc" -ne 2 ]; then',
    '    # 进程还活着但端口没起来：先清理再重试',
    '    kill_set main_pids TERM',
    '    kill_set host_pids TERM',
    '    sleep 1',
    '    kill_set main_pids KILL',
    '    sleep 1',
    '  fi',
    '  wait_port_free || true',
    '  sleep 2',
    '  attempt=$((attempt + 1))',
    'done',
    'echo "[$(stamp)] FAILED: 未能带端口启动，回退为正常启动 DSH（保证应用可用）"',
    'if [ -n "$(main_pids)" ] || [ -n "$(host_pids)" ]; then',
    '  kill_set main_pids TERM',
    '  kill_set host_pids TERM',
    '  sleep 2',
    '  kill_set main_pids KILL',
    '  sleep 1',
    'fi',
    'open -a "$APP_BUNDLE" 2>/dev/null || nohup env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS "$APP_BIN" >>"$LOG" 2>&1 &',
    'write_result failed port-not-ready',
    'exit 1',
  ]
  return lines.join('\n') + '\n'
}
