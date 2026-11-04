import { EventEmitter } from "node:events";

export class EventBus {
	private emitter = new EventEmitter();

	emit(name: string, data: unknown): void {
		this.emitter.emit("event", name, data);
	}

	on(handler: (name: string, data: unknown) => void): () => void {
		this.emitter.on("event", handler);
		return () => this.emitter.off("event", handler);
	}
}
