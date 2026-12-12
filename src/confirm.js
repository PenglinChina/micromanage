// 签字通道判定：谁能声称「用户签字了」。
//
// 只有真终端（isatty）能记 `by: 'user'`。其它一律是 agent 代签，记 `by: 'agent'`。
// 这不是安全边界——PTY 可以伪造（script / winpty / node-pty）——它的作用是
// 把「伪造用户签字」降级成「明着代签」：骗得过门，骗不过账。
//
// 提示文案保持命令无关：签字（mm confirm）和跳过（mm override）共用这一句，
// 写死某个命令名就会在另一条路上说错话。

export function signChannel({ interactive, attest }) {
  if (attest !== undefined) {
    if (attest === true) return { ok: false, reason: '--attest 需要值：--attest agent' };
    if (String(attest) !== 'agent') {
      return { ok: false, reason: '--attest 只接受 agent——不能自证是用户' };
    }
  }
  if (interactive) return { ok: true, channel: 'tty', by: 'user' };
  if (attest === 'agent') return { ok: true, channel: 'attested', by: 'agent' };
  return {
    ok: false,
    reason:
      '这一步需要终端确认（当前不是 TTY）。两条路：\n' +
      '  1. 让用户在自己终端里跑这条命令，自己决定（记成用户签字）；\n' +
      '  2. 由你代签：加 --attest agent（账本记成「agent 代签」，不是用户签字）。',
  };
}

/** 给 status / render 用的人话。 */
export function signerLabel(by) {
  return by === 'user' ? '你（终端确认）' : 'agent 代签';
}
