// 运行时生命周期门：apply 开启新一代，dispose 使当前代失效；旧异步回包只能结清 Promise，不能写入共享状态。
export function createLifecycle() {
  let generation = 1;
  let active = true;
  return {
    token: () => generation,
    current: (token) => active && token === generation,
    begin() { generation += 1; active = true; return generation; },
    invalidate() { generation += 1; active = false; },
  };
}
