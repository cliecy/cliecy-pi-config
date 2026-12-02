// 使得 `import { Type } from 'typebox'` 在 node --test 环境下解析到本目录的桩模块。
export async function resolve(specifier, context, nextResolve) {
	if (specifier === 'typebox') {
		return { shortCircuit: true, url: new URL('./typebox-stub.mjs', import.meta.url).href };
	}
	return nextResolve(specifier, context);
}
