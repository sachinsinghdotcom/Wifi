(function () {
  "use strict";

  // ---------------- State ----------------
  const SERVER_MAP = { ASRS: "Server 1", Dispatch: "Server 2" };
  let state = {
    token: localStorage.getItem("enderperl_token") || null,
    department: localStorage.getItem("enderperl_department") || null,
    username: null,
    isAdmin: false,
    socket: null,
    pc: null,
    localStream: null,
    callPeer: null, // username currently in a call with
    transmitting: false
  };

  // ---------------- DOM refs ----------------
  const $ = (id) => document.getElementById(id);
  const loginView = $("loginView");
  const appView = $("appView");

  const nameInput = $("nameInput");
  const deptInput = $("deptInput");
  const serverDisplay = $("serverDisplay");
  const passInput = $("passInput");
  const loginForm = $("loginForm");
  const loginError = $("loginError");

  const serverBadge = $("serverBadge");
  const connDot = $("connDot");
  const connText = $("connText");
  const onlineCount = $("onlineCount");
  const adminStatus = $("adminStatus");
  const deptSwitch = $("deptSwitch");
  const meLabel = $("meLabel");
  const logsBtn = $("logsBtn");
  const logoutBtn = $("logoutBtn");

  const presenceList = $("presenceList");
  const presenceCount = $("presenceCount");

  const chatDeptLabel = $("chatDeptLabel");
  const chatMessages = $("chatMessages");
  const chatForm = $("chatForm");
  const chatInput = $("chatInput");

  const txIndicator = $("txIndicator");
  const localVideo = $("localVideo");
  const remoteVideo = $("remoteVideo");
  const remoteLabel = $("remoteLabel");
  const startCamBtn = $("startCamBtn");
  const endCallBtn = $("endCallBtn");
  const callStatus = $("callStatus");

  const logsModal = $("logsModal");
  const closeLogsBtn = $("closeLogsBtn");
  const logsTbody = $("logsTbody");

  const incomingCallModal = $("incomingCallModal");
  const incomingCallText = $("incomingCallText");
  const acceptCallBtn = $("acceptCallBtn");
  const rejectCallBtn = $("rejectCallBtn");

  // ---------------- Login screen wiring ----------------
  deptInput.addEventListener("change", () => {
    serverDisplay.value = SERVER_MAP[deptInput.value]
      ? `${SERVER_MAP[deptInput.value]} (${deptInput.value})`
      : "";
  });

  loginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    loginError.textContent = "";
    const name = nameInput.value.trim();
    const department = deptInput.value;
    const password = passInput.value;
    if (!name || !department || !password) return;

    try {
      const res = await fetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, department, password })
      });
      const data = await res.json();
      if (!data.ok) {
        loginError.textContent = data.error || "Login failed";
        return;
      }
      persistSession(data);
      enterApp(data);
    } catch (err) {
      loginError.textContent = "Cannot reach Enderperl server.";
    }
  });

  function persistSession(data) {
    localStorage.setItem("enderperl_token", data.token);
    localStorage.setItem("enderperl_department", data.department);
  }

  // ---------------- Auto-login on load ----------------
  async function tryAutoLogin() {
    if (!state.token) return showLogin();
    try {
      const res = await fetch("/api/auto-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: state.token, department: state.department })
      });
      const data = await res.json();
      if (!data.ok) {
        localStorage.removeItem("enderperl_token");
        localStorage.removeItem("enderperl_department");
        return showLogin();
      }
      enterApp(data);
    } catch (err) {
      // server unreachable yet; fall back to login form
      showLogin();
    }
  }

  function showLogin() {
    loginView.classList.remove("hidden");
    appView.classList.add("hidden");
  }

  // ---------------- Enter app ----------------
  function enterApp(data) {
    state.token = data.token;
    state.department = data.department;
    state.username = data.username;
    state.isAdmin = data.isAdmin;

    loginView.classList.add("hidden");
    appView.classList.remove("hidden");

    serverBadge.textContent = `${data.server} (${data.department})`;
    meLabel.textContent = `${data.username}${data.isAdmin ? " (admin)" : ""}`;
    deptSwitch.value = data.department;
    chatDeptLabel.textContent = `— ${data.department}`;
    logsBtn.classList.toggle("hidden", !data.isAdmin);

    loadChatHistory(data.department);
    connectSocket();
  }

  // ---------------- Socket.IO ----------------
  function connectSocket() {
    if (state.socket) state.socket.disconnect();
    state.socket = io();

    state.socket.on("connect", () => {
      setConnUI(true);
      state.socket.emit("join", { token: state.token, department: state.department });
    });

    state.socket.on("disconnect", () => setConnUI(false));
    state.socket.on("connect_error", () => setConnUI(false));

    state.socket.on("joined", (info) => {
      serverBadge.textContent = `${info.server} (${info.department})`;
    });

    state.socket.on("join-error", (info) => {
      loginError.textContent = info.error || "Session expired, please log in again.";
      doLogout(true);
    });

    state.socket.on("presence", (p) => renderPresence(p));

    state.socket.on("chat-message", (entry) => appendChatMessage(entry));

    // --- WebRTC signaling ---
    state.socket.on("call-user", ({ from }) => showIncomingCall(from));
    state.socket.on("call-accept", ({ from }) => onCallAccepted(from));
    state.socket.on("call-reject", ({ from }) => {
      callStatus.textContent = `${from} declined the call.`;
      cleanupCall();
    });
    state.socket.on("webrtc-signal", ({ from, signal }) => handleSignal(from, signal));
    state.socket.on("call-end", ({ from }) => {
      callStatus.textContent = `Call with ${from} ended.`;
      cleanupCall();
    });
  }

  function setConnUI(connected) {
    connDot.classList.toggle("online", connected);
    connDot.classList.toggle("offline", !connected);
    connText.textContent = connected
      ? `Connected to ${SERVER_MAP[state.department]}`
      : "Disconnected — reconnecting…";
  }

  // ---------------- Department switching ----------------
  deptSwitch.addEventListener("change", () => {
    const dept = deptSwitch.value;
    state.department = dept;
    localStorage.setItem("enderperl_department", dept);
    serverBadge.textContent = `${SERVER_MAP[dept]} (${dept})`;
    chatDeptLabel.textContent = `— ${dept}`;
    chatMessages.innerHTML = "";
    loadChatHistory(dept);
    if (state.socket && state.socket.connected) {
      state.socket.emit("join", { token: state.token, department: dept });
    }
  });

  // ---------------- Presence rendering ----------------
  function renderPresence(p) {
    onlineCount.textContent = `${p.count} online`;
    presenceCount.textContent = `(${p.count})`;
    adminStatus.textContent = `Admin: ${p.adminOnline ? "online" : "offline"}`;
    adminStatus.classList.toggle("online", p.adminOnline);
    adminStatus.classList.toggle("offline", !p.adminOnline);

    presenceList.innerHTML = "";
    p.online.forEach((u) => {
      const li = document.createElement("li");
      const info = document.createElement("div");
      info.className = "user-info";

      const dot = document.createElement("span");
      dot.className = "status-dot online";
      info.appendChild(dot);

      const name = document.createElement("span");
      name.textContent = u.username;
      info.appendChild(name);

      const dept = document.createElement("span");
      dept.className = "user-dept";
      dept.textContent = `(${u.department})`;
      info.appendChild(dept);

      if (u.isAdmin) {
        const tag = document.createElement("span");
        tag.className = "admin-tag";
        tag.textContent = "admin";
        info.appendChild(tag);
      }
      if (u.transmitting) {
        const blink = document.createElement("span");
        blink.className = "blink-dot";
        blink.title = "Live voice/video transmission";
        info.appendChild(blink);
      }

      li.appendChild(info);

      if (u.username !== state.username && u.department === state.department) {
        const btn = document.createElement("button");
        btn.className = "call-mini-btn";
        btn.textContent = "Call";
        btn.addEventListener("click", () => startCall(u.username));
        li.appendChild(btn);
      }

      presenceList.appendChild(li);
    });
  }

  // ---------------- Chat ----------------
  async function loadChatHistory(department) {
    try {
      const res = await fetch(`/api/chat/${department}`);
      const data = await res.json();
      chatMessages.innerHTML = "";
      if (data.ok) data.messages.forEach(appendChatMessage);
    } catch (err) {
      /* ignore, will populate live as messages arrive */
    }
  }

  function appendChatMessage(entry) {
    const div = document.createElement("div");
    div.className = "chat-msg";
    const time = new Date(entry.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    div.innerHTML = `<span class="who">${escapeHtml(entry.username)}</span>${escapeHtml(entry.message)}<span class="when">${time}</span>`;
    chatMessages.appendChild(div);
    chatMessages.scrollTop = chatMessages.scrollHeight;
  }

  function escapeHtml(str) {
    const d = document.createElement("div");
    d.textContent = str;
    return d.innerHTML;
  }

  chatForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const msg = chatInput.value.trim();
    if (!msg || !state.socket) return;
    state.socket.emit("chat-message", { message: msg });
    chatInput.value = "";
  });

  // ---------------- Logout ----------------
  logoutBtn.addEventListener("click", () => doLogout(false));

  async function doLogout(silent) {
    cleanupCall();
    try {
      await fetch("/api/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: state.token })
      });
    } catch (e) { /* ignore */ }
    if (state.socket) state.socket.disconnect();
    localStorage.removeItem("enderperl_token");
    localStorage.removeItem("enderperl_department");
    state.token = null;
    if (!silent) {
      nameInput.value = "";
      passInput.value = "";
      loginError.textContent = "";
    }
    showLogin();
  }

  // ---------------- Admin logs ----------------
  let logsInterval = null;

  logsBtn.addEventListener("click", async () => {
    logsModal.classList.remove("hidden");
    await refreshLogs();
    if (logsInterval) clearInterval(logsInterval);
    logsInterval = setInterval(refreshLogs, 5000);
  });

  closeLogsBtn.addEventListener("click", () => {
    logsModal.classList.add("hidden");
    if (logsInterval) clearInterval(logsInterval);
  });

  async function refreshLogs() {
    try {
      const res = await fetch(`/api/logs?token=${encodeURIComponent(state.token)}`);
      const data = await res.json();
      logsTbody.innerHTML = "";
      if (!data.ok) return;
      data.logs.forEach((l) => {
        const tr = document.createElement("tr");
        tr.innerHTML = `<td>${new Date(l.timestamp).toLocaleString()}</td><td>${escapeHtml(l.type)}</td><td>${escapeHtml(l.username)}</td><td>${escapeHtml(l.department)}</td><td>${escapeHtml(l.details)}</td>`;
        logsTbody.appendChild(tr);
      });
    } catch (err) { /* ignore */ }
  }

  // ---------------- WebRTC voice/video ----------------
  const RTC_CONFIG = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };

  startCamBtn.addEventListener("click", async () => {
    try {
      state.localStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: true
      });
      localVideo.srcObject = state.localStream;
      startCamBtn.classList.add("hidden");
      callStatus.textContent = "Camera ready. Tap Call next to someone online to start.";
    } catch (err) {
      callStatus.textContent = "Could not access camera/microphone: " + err.message;
    }
  });

  async function ensureLocalStream() {
    if (state.localStream) return state.localStream;
    state.localStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: "environment" } },
      audio: true
    });
    localVideo.srcObject = state.localStream;
    startCamBtn.classList.add("hidden");
    return state.localStream;
  }

  function createPeerConnection(peerUsername) {
    const pc = new RTCPeerConnection(RTC_CONFIG);
    pc.onicecandidate = (e) => {
      if (e.candidate) {
        state.socket.emit("webrtc-signal", { to: peerUsername, signal: { type: "ice", candidate: e.candidate } });
      }
    };
    pc.ontrack = (e) => {
      remoteVideo.srcObject = e.streams[0];
      remoteLabel.textContent = peerUsername;
    };
    pc.onconnectionstatechange = () => {
      if (["disconnected", "failed", "closed"].includes(pc.connectionState)) {
        setTransmitting(false);
      } else if (pc.connectionState === "connected") {
        setTransmitting(true);
        callStatus.textContent = `Live with ${peerUsername}`;
      }
    };
    return pc;
  }

  async function startCall(targetUsername) {
    try {
      await ensureLocalStream();
    } catch (err) {
      callStatus.textContent = "Camera/mic permission needed to call.";
      return;
    }
    state.callPeer = targetUsername;
    callStatus.textContent = `Calling ${targetUsername}…`;
    endCallBtn.classList.remove("hidden");
    state.socket.emit("call-user", { to: targetUsername });
  }

  function showIncomingCall(from) {
    incomingCallText.textContent = `Incoming call from ${from}`;
    incomingCallModal.classList.remove("hidden");

    const accept = async () => {
      cleanup();
      try {
        await ensureLocalStream();
      } catch (err) {
        callStatus.textContent = "Camera/mic permission needed to accept call.";
        state.socket.emit("call-reject", { to: from });
        return;
      }
      state.callPeer = from;
      endCallBtn.classList.remove("hidden");
      callStatus.textContent = `Connecting to ${from}…`;
      state.socket.emit("call-accept", { to: from });
    };
    const reject = () => {
      cleanup();
      state.socket.emit("call-reject", { to: from });
    };
    function cleanup() {
      incomingCallModal.classList.add("hidden");
      acceptCallBtn.removeEventListener("click", accept);
      rejectCallBtn.removeEventListener("click", reject);
    }
    acceptCallBtn.addEventListener("click", accept);
    rejectCallBtn.addEventListener("click", reject);
  }

  // Callee accepted -> caller now creates the offer
  async function onCallAccepted(from) {
    callStatus.textContent = `${from} accepted. Connecting…`;
    state.pc = createPeerConnection(from);
    state.localStream.getTracks().forEach((t) => state.pc.addTrack(t, state.localStream));
    const offer = await state.pc.createOffer();
    await state.pc.setLocalDescription(offer);
    state.socket.emit("webrtc-signal", { to: from, signal: { type: "offer", sdp: offer } });
  }

  async function handleSignal(from, signal) {
    if (signal.type === "offer") {
      if (!state.pc) state.pc = createPeerConnection(from);
      if (state.localStream) {
        state.localStream.getTracks().forEach((t) => {
          const already = state.pc.getSenders().some((s) => s.track === t);
          if (!already) state.pc.addTrack(t, state.localStream);
        });
      }
      await state.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
      const answer = await state.pc.createAnswer();
      await state.pc.setLocalDescription(answer);
      state.socket.emit("webrtc-signal", { to: from, signal: { type: "answer", sdp: answer } });
    } else if (signal.type === "answer") {
      if (state.pc) await state.pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
    } else if (signal.type === "ice") {
      if (state.pc) {
        try {
          await state.pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
        } catch (e) { /* ignore late candidates */ }
      }
    }
  }

  endCallBtn.addEventListener("click", () => {
    if (state.callPeer) state.socket.emit("call-end", { to: state.callPeer });
    cleanupCall();
    callStatus.textContent = "Call ended.";
  });

  function cleanupCall() {
    if (state.pc) {
      state.pc.close();
      state.pc = null;
    }
    remoteVideo.srcObject = null;
    remoteLabel.textContent = "Remote";
    endCallBtn.classList.add("hidden");
    state.callPeer = null;
    setTransmitting(false);
  }

  function setTransmitting(active) {
    state.transmitting = active;
    txIndicator.innerHTML = active ? '<span class="blink-dot" title="Transmitting live"></span>' : "";
    if (state.socket && state.socket.connected) {
      state.socket.emit("transmit-status", { active, kind: "video" });
    }
  }

  // ---------------- Boot ----------------
  tryAutoLogin();
})();
