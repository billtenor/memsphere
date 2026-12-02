# OS 边界与测试层级

这里的 `.integration.test.ts` 验证存在操作系统差异的真实系统适配行为，default/full 都在 Linux、macOS、Windows 执行一次。这是声明 OS 契约的唯一方式；只用文件、Git 或进程准备数据、但契约本身与操作系统无关的用例放在 `test/` 根目录作为普通集成。

- `process/`：ACP 传输、启动失败、进程适配及执行器取消清理。
- `cli/`：Windows 命令行参数传递等原生 CLI 会话边界。
- `locks/`：跨进程锁、并发发布与进程退出后的记录一致性。
- `rewind/`：回溯时的进程树、进程身份与业务 Store 锁。
- `filesystem/`：路径、大小写、链接、权限、文件发布与配置边界。
- `git/`：真实 Git、checkout、Project 修复及 linked worktree。
- `memory-publication/`：Embedded ChangeSet 依赖的 worktree 管理目录身份（回收复用后的 birthtime 等）。

从混合文件拆出的 `.system.test.ts` 也可能保留在这里，但它们验证命令、产品 HTTP 或完整服务功能，归系统作业在三个系统运行，Windows 专有用例按实际适用条件执行。目录不能覆盖文件明确声明的测试层级。

CI 执行器自身的 OS 契约（进程回收、测试发现的路径分隔符）保留在受保护的 `test/ci/platform/`。Windows 专有 API 用例保留适用平台 skip，不把跳过说成该系统验证通过。
