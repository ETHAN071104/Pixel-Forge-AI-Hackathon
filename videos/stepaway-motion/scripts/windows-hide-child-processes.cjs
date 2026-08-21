// HyperFrames 0.8.3 launches several console-subsystem tools while rendering.
// On Windows systems whose default console host is Windows Terminal, each tool
// can otherwise create a visible terminal window. This preload keeps the child
// processes fully functional while forcing their windows to stay hidden.
if (process.platform === 'win32') {
  const childProcess = require('node:child_process')
  const { syncBuiltinESMExports } = require('node:module')

  const hiddenOptions = (options) => ({
    ...(options && typeof options === 'object' ? options : {}),
    windowsHide: true,
  })

  const originalSpawn = childProcess.spawn
  childProcess.spawn = function spawnHidden(command, args, options) {
    if (Array.isArray(args)) {
      return originalSpawn.call(this, command, args, hiddenOptions(options))
    }
    return originalSpawn.call(this, command, hiddenOptions(args))
  }

  const originalSpawnSync = childProcess.spawnSync
  childProcess.spawnSync = function spawnSyncHidden(command, args, options) {
    if (Array.isArray(args)) {
      return originalSpawnSync.call(this, command, args, hiddenOptions(options))
    }
    return originalSpawnSync.call(this, command, hiddenOptions(args))
  }

  const originalExecFile = childProcess.execFile
  childProcess.execFile = function execFileHidden(file, ...input) {
    const callback = typeof input.at(-1) === 'function' ? input.pop() : undefined
    const args = Array.isArray(input[0]) ? input.shift() : []
    const options = hiddenOptions(input[0])
    return callback
      ? originalExecFile.call(this, file, args, options, callback)
      : originalExecFile.call(this, file, args, options)
  }

  const originalExecFileSync = childProcess.execFileSync
  childProcess.execFileSync = function execFileSyncHidden(file, ...input) {
    const args = Array.isArray(input[0]) ? input.shift() : []
    return originalExecFileSync.call(this, file, args, hiddenOptions(input[0]))
  }

  syncBuiltinESMExports()
}
