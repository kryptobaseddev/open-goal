// Self-contained: context is the OpenCode TUI plugin context the host passes.
declare const plugin: { id: string; setup(context: any): Promise<() => void> }
export default plugin
