// 语法检查。不用 shell 循环，Windows 上也能跑。
import { spawnSync } from "node:child_process"
import { readdirSync } from "node:fs"

const files = [".", "src", "bin", "scripts", "test"].flatMap((dir) =>
  readdirSync(dir).filter((name) => name.endsWith(".mjs")).map((name) => `${dir}/${name}`))
const bad = files.filter((file) => spawnSync(process.execPath, ["--check", file], { stdio: "inherit" }).status !== 0)
console.log(bad.length ? `语法有误：${bad.join("、")}` : `${files.length} 个文件语法正常`)
process.exitCode = bad.length ? 1 : 0
