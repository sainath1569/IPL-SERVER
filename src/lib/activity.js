/** When a real visitor last used the server (any request or live-socket event that is not our own keep-awake ping). */
let last = Date.now(); // starting up counts: a visitor's request is what wakes a sleeping free server

export const touch = () => { last = Date.now(); };
export const idleMs = () => Date.now() - last;
export const KEEP_AWAKE_HEADER = 'x-keep-awake';
