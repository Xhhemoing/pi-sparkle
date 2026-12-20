import { deliveryCommand } from "./command.js";

process.exitCode = await deliveryCommand(process.argv.slice(2), {
  stdout: text => process.stdout.write(`${text}\n`),
  stderr: text => process.stderr.write(`${text}\n`)
});
