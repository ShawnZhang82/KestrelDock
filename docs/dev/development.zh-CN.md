# 开发与发布指南

[English](./development.md) | [简体中文](./development.zh-CN.md) · [← 文档目录](../README.md)

本指南介绍本地开发流程、质量检查、Git Hooks 和维护者交付命令。普通开发本身不会自动创建或发布 Release。

## 1. 前置条件与源码准备

- Node.js >= 22.5.0。
- npm 和 Git。
- KestrelDock 源码仓库的本地副本。

典型源码准备步骤：

    git clone https://github.com/ShawnZhang82/KestrelDock.git
    cd KestrelDock
    npm install

运行仓库中的 CLI 前，先构建 TypeScript 输出：

    npm run build

执行 npm link 后，可在本地使用 kdk 和 kestreldock 两个 CLI 别名。

## 2. 日常开发流程

建议按以下流程开展变更：

1. 阅读相关架构和模块文档。
2. 创建范围明确的分支或隔离 worktree。
3. 实施小范围、目标清晰的修改。
4. 运行 TypeScript 检查和目标测试。
5. 如果变更影响共享行为，再运行完整测试套件。
6. 检查 git diff、git diff --check 和最终工作区状态。
7. 合并前请求独立审查。

保持变更范围明确。不要提交生成文件、本地运行状态、凭据、任务工件或无关用户文件。

## 3. 构建与类型检查

| 命令 | 用途 |
| --- | --- |
| npm run typecheck | 执行 TypeScript 检查，不生成构建文件。 |
| npm run build | 将 TypeScript 编译到 dist/。 |
| npm run clean | 删除生成的 dist/ 目录。 |

Package 使用的 CLI 入口位于 dist/dispatcher/cli。修改源码后，应重新构建再验证 CLI 行为。

## 4. 测试流程

| 命令 | 用途 / 要求 |
| --- | --- |
| npm test | 执行构建，并运行离线单元与集成测试套件。 |
| npm run test:security | 执行构建，并运行安全相关测试集合。 |
| npm run test:live | 执行构建并运行 live oMLX 集成冒烟测试，需要本机 oMLX 环境可用。 |
| npm run test:runner | 运行测试执行器自身的测试。 |
| npm run benchmark | 构建并启动 CLI benchmark 工作流。 |
| npm run deploy:test | 运行 Release 工件与部署辅助脚本的测试。 |

开发迭代时先运行最相关的目标测试；提交合并请求前再运行 npm test。Live 测试依赖本地模型/运行时环境，不应当作离线环境必需检查。

## 5. Git Hooks

使用以下命令安装仓库的 pre-commit Hook：

    npm run hooks:install

该命令会将 Git hooksPath 配置到仓库的 .githooks 目录，并赋予 pre-commit 脚本执行权限。在自动化环境中依赖 Hook 前，应先审阅 Hook 的实际行为。

## 6. Ship 辅助脚本：提交与推送

Ship 脚本是维护者便利工具，不是普通文档或测试命令：

    npm run ship -- "docs: update contributor guide"

它会运行 typecheck、npm test、npm pack --dry-run，然后通过 git add -A 暂存所有变更，创建提交并推送当前分支。--no-push 选项仍会创建提交，只跳过推送。

**重要：** 使用前先检查 git status --short。由于脚本会暂存所有变更，它可能包含无关未跟踪文件或用户自己的补丁。如果工作区中有必须保持原样的文件，应优先手动暂存所需文件。

## 7. Release 辅助脚本：版本、Tag 与 GitHub Release

Release 是独立的维护者操作：

    npm run release -- --dry-run patch
    npm run release -- patch

Dry-run 会执行检查和 npm pack --dry-run，但不会修改版本或推送 Tag。正式 Release 会：

1. 要求工作区干净。
2. 执行 typecheck 和 npm test。
3. 使用 patch、minor、major 或指定版本号更新 Package 版本。
4. 创建对应的版本提交和 Tag。
5. 推送分支和 Tag，触发 GitHub Release 工作流来打包并发布 Release 工件。

普通文档或代码变更不要执行正式 Release 命令。它会改变 Package 版本和 Tag 状态，并启动 Release 发布流程。

## 8. 部署工件辅助命令

仓库还提供用于构建和校验部署工件的脚本：

- npm run deploy:build
- npm run deploy:verify
- npm run deploy:install
- npm run deploy:test

这些属于部署/维护者工作流。修改运行中的服务前，请遵循部署指南，验证备份、目标节点身份、工件校验和回滚方案。

## 9. 文档贡献检查清单

- 保持英文和简体中文指南内容同步。
- 确认所有相对 Markdown 链接和标题锚点有效。
- 优先链接已有架构和功能文档，避免重复复制大段说明。
- 对照当前 CLI 实现核实命令示例。
- 不要在文档中写入真实凭据、机器私有地址或用户专属文件系统路径。
- 运行 git diff --check，并检查最终变更文件清单。

## 相关指南

- [快速开始](../user/getting-started.zh-CN.md)
- [CLI 命令参考](../user/cli-reference.zh-CN.md)
- [配置说明](../user/configuration.zh-CN.md)
- [多节点联邦](../user/multi-node-federation.zh-CN.md)
- [系统升级与发布管理](../user/upgrade-management.zh-CN.md)
- [系统架构](./architecture.md)
