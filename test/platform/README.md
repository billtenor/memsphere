# OS 边界与测试层级

这里的 `.integration.test.ts` 验证存在操作系统差异的真实系统适配行为，default/full 都在 Linux、macOS、Windows 执行一次。放在这里是声明 OS 契约的唯一方式。

## 判定规则（按用例）

一条用例放在这里，当且仅当它有断言可能在某个系统通过、在另一个系统失败，且差异来自它实际发起的真实调用：

- 路径身份与规范化：对产品输出或判断的真实路径做比较、包含、冲突或逃逸判断，结果依赖 realpath、macOS `/private` 前缀、Windows 短文件名/盘符/分隔符或大小写；
- symlink、junction、硬链接的创建、跟随或拒绝；
- 真实权限位本身被断言（例如检测文件模式变化、用户私有权限）；
- 原生锁在跨进程间的行为，进程退出或被杀后的锁与记录恢复，真实子进程的启动、超时终止、进程树与 argv 传递；
- 真实的 rename 覆盖、硬链接不覆盖发布、目录替换、打开中文件的共享冲突，以及真实并发 I/O 竞争；
- 工具按系统转换的换行（git autocrlf 等）；
- 文件系统身份元数据（birthtime、inode、dev）的真实取值；
- 只有某个系统才执行的代码分支（Windows 专有用例）。

以下放在 `test/` 根目录作为普通集成（default 只跑 Linux，full 跑三个系统）：

- Git、文件或进程只用来准备数据，断言的是业务规则；
- 失败由 mock、monkeypatch 或注入回调伪造；
- 进程内并发（三个系统的原生锁都按文件句柄加锁，语义一致），以及"持有锁时操作是否等待"这类判断代码路径是否取锁的用例；
- 用真实操作（chmod、把目标换成目录等）制造失败，但断言只关心失败后的回滚，三个系统结果相同；
- 字符串中的 `\r\n`、BOM 等被解析的字节内容，`realpath(tmpdir())` 这类 fixture 规范化，以及用例里固定 `platform` 参数的模拟；
- 纯解析、校验、渲染和状态迁移。

混合文件按用例拆分；同一业务文件可以同时存在于这里和根目录。

## 目录

- `process/`：ACP 传输、启动失败、子进程超时终止、进程适配、daemon 与 socket、执行器取消清理。
- `locks/`：原生锁的跨进程行为与进程被杀后的记录一致性。
- `rewind/`：回溯时的进程树、进程身份与业务 Store 锁。
- `filesystem/`：路径规范化、大小写、链接、权限、文件发布与替换语义。
- `git/`：Git 换行转换、linked worktree 与 Project 路径身份、符号链接目录。
- `memory-publication/`：Embedded ChangeSet 依赖的 worktree 路径与管理目录身份（birthtime），以及持锁进程退出后的 admission 释放。
- `cli/`：Windows 命令行参数传递、CLI 输出管道关闭等原生边界。

`.system.test.ts` 无论放在哪里，都在 default 的 Linux 和 full 的三个系统运行，目录不会让它在 default 的 macOS、Windows 运行；只有含 OS 契约用例的系统测试才放在这里，以保持目录含义一致。目录不能覆盖文件声明的测试层级。

CI 执行器自身的 OS 契约（进程回收、测试发现的路径分隔符）保留在受保护的 `test/ci/platform/`。Windows 专有用例保留适用平台 skip，不把跳过说成该系统验证通过。
