// The existing file_operations implementation, shared by the desktop and the hosted file worker.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from '../security/toolProcess.js';
import { augmentEnvPath } from '../../utils/envPath.js';
import { prepareWrite } from '../../utils/lineEndings.js';
import { runManagedProcess, resolveExecutionTimeoutMs } from './tools/runSpawnedProcess.js';
import { guardFileMutation } from '../security/runtimeFileGuard.js';
export const executeLegacyFileOperation = async ({ operation, path: filePath, content, destination, encoding = 'utf8', args = [], timeoutMs, timeout }, authToken, context) => {
      console.log(`Tool call: executeFileOperations with operation: ${operation}, path: ${filePath}, args: ${args}`);

      if (!operation || !filePath) {
        return JSON.stringify({ success: false, error: 'Operation and path are required for file operations.', operation, path: filePath });
      }

      if (filePath.includes('..')) {
        return JSON.stringify({ success: false, error: "Relative paths with '..' are not allowed.", operation, path: filePath });
      }

      // CRITICAL: Prevent reading image files - they should be handled by vision models
      if (operation === 'read') {
        const imageExtensions = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico'];
        const fileExt = path.extname(filePath).toLowerCase();

        if (imageExtensions.includes(fileExt)) {
          return JSON.stringify({
            success: false,
            error: `Cannot read image file '${filePath}' using file_operations. Images uploaded by users are automatically available for vision analysis. If you need to analyze an image, simply describe what you see in the uploaded image - no tool call needed.`,
            operation,
            path: filePath,
            hint: 'Images are processed automatically by vision-capable models. Do not use file_operations to read them.',
          });
        }
      }

      // Handle non-execute operations
      if (operation !== 'execute') {
        try {
          let result;
          switch (operation) {
            case 'read':
              // Prevent reading image files - images should be uploaded and analyzed via vision API
              const imageExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.svg'];
              const fileExt = path.extname(filePath).toLowerCase();
              if (imageExtensions.includes(fileExt)) {
                return JSON.stringify({
                  success: false,
                  error: `Cannot read image file '${filePath}' using file_operations. Images uploaded by users are automatically available for vision analysis. If you need to process this image, ask the user to upload it directly in the chat.`,
                  operation,
                  path: filePath,
                  hint: 'Image files are handled through the vision API, not file operations. Users should upload images directly in the chat for analysis.',
                });
              }
              const data = await fs.readFile(filePath, encoding);
              result = { operation, path: filePath, absolutePath: path.resolve(filePath), content: data, size: data.length };
              break;
            case 'write':
              if (content === undefined || content === null) {
                return JSON.stringify({
                  success: false,
                  error: 'Content parameter is required for write operation. Please provide the content to write to the file.',
                  operation,
                  path: filePath,
                  hint: 'When using the file_operations tool with operation "write", you must provide a "content" parameter with the text content you want to write to the file.',
                });
              }
              {
                const blocked = guardFileMutation({ targetPath: filePath, content: String(content), context });
                if (blocked) return JSON.stringify({ ...blocked, operation });
              }

              // Create directory structure before writing file
              const fileDir = path.dirname(filePath);
              await fs.mkdir(fileDir, { recursive: true });

              // Only TEXT encodings get line-ending reconciliation. Under
              // base64 (or hex) `content` is an encoded blob whose decoded
              // bytes are arbitrary, and rewriting \n inside it would corrupt
              // the file it decodes to.
              const isTextEncoding = /^(utf-?8|ascii|latin1|binary|utf-?16le|ucs-?2)$/i.test(encoding || 'utf8');
              const toWrite = isTextEncoding
                ? (await prepareWrite(filePath, content)).content
                : content;

              await fs.writeFile(filePath, toWrite, encoding);
              result = { operation, path: filePath, bytesWritten: Buffer.from(toWrite, encoding).length };
              break;
            case 'list':
              const items = await fs.readdir(filePath, { withFileTypes: true });
              result = {
                operation,
                path: filePath,
                items: items.map((item) => ({
                  name: item.name,
                  type: item.isDirectory() ? 'directory' : 'file',
                })),
              };
              break;
            case 'mkdir':
              await fs.mkdir(filePath, { recursive: true });
              result = { operation, path: filePath, created: true };
              break;
            case 'exists':
              try {
                await fs.access(filePath, fs.constants.F_OK); // Check for existence
                result = { operation, path: filePath, exists: true };
              } catch {
                result = { operation, path: filePath, exists: false };
              }
              break;
            case 'copy':
              if (!destination) {
                return JSON.stringify({ success: false, error: 'Destination required for copy operation', operation, path: filePath });
              }
              if (destination.includes('..')) {
                return JSON.stringify({
                  success: false,
                  error: "Relative destination paths with '..' are not allowed.",
                  operation,
                  path: filePath,
                  destination,
                });
              }
              await fs.copyFile(filePath, destination);
              result = { operation, path: filePath, destination, copied: true };
              break;
            case 'move':
              if (!destination) {
                return JSON.stringify({ success: false, error: 'Destination required for move operation', operation, path: filePath });
              }
              if (destination.includes('..')) {
                return JSON.stringify({
                  success: false,
                  error: "Relative destination paths with '..' are not allowed.",
                  operation,
                  path: filePath,
                  destination,
                });
              }
              {
                const blocked = guardFileMutation({ targetPath: filePath, destination, context });
                if (blocked) return JSON.stringify({ ...blocked, operation });
              }
              await fs.rename(filePath, destination);
              result = { operation, path: filePath, destination, moved: true };
              break;
            case 'delete': {
              const delBlocked = guardFileMutation({ targetPath: filePath, context });
              if (delBlocked) return JSON.stringify({ ...delBlocked, operation });
              // Advertised in the schema but never implemented ("Unknown file operation: delete").
              const target = path.resolve(filePath);
              // Inside the hosted tool sandbox only the caller's own workspace is writable: the kernel bounds
              // this. Everywhere else it is bounded here: inside the workspace, never the workspace itself.
              if (process.env.AGNT_TOOL_SANDBOX !== '1') {
                const { getWorkspaceRoot } = await import('../../utils/workspaceRoot.js');
                const root = path.resolve(await getWorkspaceRoot(context?.userId));
                const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
                if (fold(target) === fold(root) || !fold(target).startsWith(fold(root) + path.sep)) {
                  return JSON.stringify({ success: false, error: `delete only removes files and folders inside the workspace (${root}).`, operation, path: filePath });
                }
              }
              // lstat: a symlink is removed as a link, never followed.
              const stat = await fs.lstat(target);
              await fs.rm(target, { recursive: stat.isDirectory(), force: false });
              result = { operation, path: filePath, deleted: true, type: stat.isDirectory() ? 'directory' : 'file' };
              break;
            }
            default:
              // This case should ideally not be reached if operation is validated by schema,
              // but as a fallback for unknown operations not being 'execute'.
              return JSON.stringify({ success: false, error: `Unknown file operation: ${operation}`, operation, path: filePath });
          }
          return JSON.stringify({ success: true, ...result });
        } catch (error) {
          console.error(`File operation failed: ${operation} on ${filePath}`, error);
          return JSON.stringify({ success: false, error: `File operation '${operation}' failed: ${error.message}`, operation, path: filePath });
        }
      }

      // Handle 'execute' operation
      const execArgs = Array.isArray(args) ? args.map(String) : [];

      return new Promise(async (resolve) => {
        let internalResolved = false; // To prevent double resolving
        const doResolve = (value) => {
          if (!internalResolved) {
            internalResolved = true;
            resolve(value);
          }
        };

        try {
          await fs.access(filePath, fs.constants.F_OK); // Check if file exists

          let commandToRun = filePath;
          let finalSpawnArgs = [...execArgs];
          const fileExt = path.extname(filePath).toLowerCase();
          const isWindows = process.platform === 'win32';

          if (fileExt === '.py') {
            commandToRun = 'python'; // Assumes 'python' (or 'python3') is in PATH
            finalSpawnArgs.unshift(filePath);
          } else if (fileExt === '.js') {
            commandToRun = 'node'; // Assumes 'node' is in PATH
            finalSpawnArgs.unshift(filePath);
          } else if (fileExt === '.sh') {
            commandToRun = isWindows ? 'bash' : 'sh'; // 'bash' on Win assumes Git Bash or WSL; 'sh' for POSIX
            finalSpawnArgs.unshift(filePath);
          } else if (fileExt === '.ps1' && isWindows) {
            commandToRun = 'powershell.exe'; // Use explicit .exe for PowerShell on Windows
            // Prepend arguments needed to run a script file, then user-provided args
            finalSpawnArgs = ['-ExecutionPolicy', 'Bypass', '-File', filePath, ...execArgs];
          } else if (fileExt === '.bat' && isWindows) {
            commandToRun = 'cmd.exe';
            finalSpawnArgs = ['/c', filePath, ...execArgs];
          }
          // For other types (e.g., .exe on Windows, or compiled binaries on POSIX),
          // commandToRun remains filePath, and finalSpawnArgs are just execArgs.

          console.log(`Attempting to execute: command='${commandToRun}', args='${JSON.stringify(finalSpawnArgs)}', original file='${filePath}'`);

          // augmentEnvPath restores user tool paths so 'python'/'node'/'sh'
          // resolve even under the minimal GUI-launch PATH on macOS.
          const childEnv = augmentEnvPath({ ...process.env });
          if (authToken) {
            let token = authToken;
            if (token.toLowerCase().startsWith('bearer ')) {
              token = token.substring(7);
            }
            childEnv.AGNT_AUTH_TOKEN = token;
          }

          const abortSignal = context?.abortSignal;
          if (abortSignal?.aborted) {
            doResolve(JSON.stringify({ success: false, cancelled: true, operation, path: filePath, args: execArgs, error: 'Not run: the run was stopped.' }));
            return;
          }

          // Accept `timeout` as an alias for `timeoutMs`. Under _executeAsync: true,
          // an omitted timeout disables the 60s sync cap so background jobs are not
          // killed prematurely; explicit numbers are always honored.
          const effectiveTimeoutMs = resolveExecutionTimeoutMs({
            timeoutMs,
            timeout,
            defaultMs: 60000,
            isAsyncToolExecution: context?.isAsyncToolExecution === true,
          });

          const childProcess = spawn(commandToRun, finalSpawnArgs, { env: childEnv });
          const outcome = await runManagedProcess(childProcess, {
            timeoutMs: effectiveTimeoutMs,
            abortSignal,
          });

          if (outcome.error) {
            console.error(
              `Failed to start process for command '${commandToRun}' with args '${JSON.stringify(finalSpawnArgs)}' (original file: '${filePath}'):`,
              outcome.error
            );
            doResolve(
              JSON.stringify({
                success: false,
                operation,
                path: filePath,
                args: execArgs,
                error: `Failed to start process '${commandToRun}': ${outcome.error.message}`,
              })
            );
            return;
          }

          const stdout = outcome.stdout.trim();
          const stderr = outcome.stderr.trim();

          if (outcome.cancelled) {
            doResolve(
              JSON.stringify({
                success: false,
                cancelled: true,
                operation,
                path: filePath,
                args: execArgs,
                stdout,
                stderr,
                error: 'Stopped: file execution was cancelled and the process tree was terminated.',
              })
            );
          } else if (outcome.timedOut) {
            const secs = Math.round(effectiveTimeoutMs / 1000);
            doResolve(
              JSON.stringify({
                success: false,
                timedOut: true,
                operation,
                path: filePath,
                args: execArgs,
                stdout,
                stderr,
                error: `File execution timed out after ${secs}s and the process tree was terminated. To allow longer runs pass timeoutMs explicitly, or for background work use _executeAsync: true (the Stop button terminates the process tree).`,
              })
            );
          } else if (outcome.code === 0) {
            doResolve(JSON.stringify({
              success: true,
              operation,
              path: filePath,
              args: execArgs,
              stdout,
              stderr,
              ...(outcome.detachedHandlesHeld ? { detachedHandlesHeld: true } : {}),
            }));
          } else {
            let errMsg = `Process exited with code ${outcome.code}`;
            if (outcome.signal) {
              errMsg = `Process terminated by signal: ${outcome.signal}`;
            }
            const fullStderr = `${stderr}${stderr && stdout ? '\n' : ''}${stdout}`;
            doResolve(
              JSON.stringify({
                success: false,
                operation,
                path: filePath,
                args: execArgs,
                stdout,
                stderr: `${errMsg}${fullStderr ? ': ' + fullStderr : ''}`.trim(),
                ...(outcome.detachedHandlesHeld ? { detachedHandlesHeld: true } : {}),
              })
            );
          }
        } catch (accessError) {
          // This catch is for fs.access errors
          if (accessError.code === 'ENOENT') {
            doResolve(JSON.stringify({ success: false, operation, path: filePath, args: execArgs, error: `File not found: ${filePath}` }));
          } else {
            // Other errors from fs.access (e.g., permission issues with the path itself)
            console.error(`Error accessing file '${filePath}' before execution:`, accessError);
            doResolve(
              JSON.stringify({
                success: false,
                operation,
                path: filePath,
                args: execArgs,
                error: `Error accessing file '${filePath}': ${accessError.message}`,
              })
            );
          }
        }
      });
    };
