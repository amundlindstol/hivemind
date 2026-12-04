import "./ui/styles.css";
import { App } from "./ui/app";

const app = new App();
// Exposed for debugging and automated screenshots.
(window as unknown as { hivemind: App }).hivemind = app;
