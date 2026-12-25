window.dataLayer = window.dataLayer || [];
  function gtag(){window.dataLayer.push(arguments);}
  gtag('js', new Date());

  gtag('config', 'G-M7B25JY4QZ');


        document.addEventListener('DOMContentLoaded', () => {

        const managerSessionToken = window.dtmManagerSessionToken?.() || localStorage.getItem("dtm_manager_session") || sessionStorage.getItem("dtm_manager_session");
        const startMeetingButton = document.getElementById("start-meeting-button");
        const meetingScheduleNotice = document.getElementById("meetingScheduleNotice");
        let checkingMeetingStatus = false;
        let scheduledMeetingAt = null;
        let scheduledMeetingTimeText = "";
        function setMeetingButtonState(ongoing) {
            if (!startMeetingButton) return;
            if (startMeetingButton.dataset?.meetingActive === String(ongoing)) return;
            if (startMeetingButton.dataset) startMeetingButton.dataset.meetingActive = String(ongoing);
            const label = ongoing ? "Join Meeting" : "Start Meeting";
            const accessibleLabel = ongoing ? "Join the live meeting" : "Start the live meeting";
            startMeetingButton.textContent = label;
            startMeetingButton.setAttribute("aria-label", accessibleLabel);
            startMeetingButton.title = accessibleLabel;
        }
        function meetingTimeLabel(value) {
            const date = new Date(value);
            if (!Number.isFinite(date.getTime())) return "";
            try { return `${new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Kigali", dateStyle: "medium", timeStyle: "short" }).format(date)} (Kigali time)`; }
            catch { return date.toLocaleString(); }
        }
        function updateMeetingScheduleCountdown() {
            if (!scheduledMeetingAt || meetingScheduleNotice.hidden) return;
            const seconds = Math.max(0, Math.floor((scheduledMeetingAt - Date.now()) / 1000));
            const hours = Math.floor(seconds / 3600);
            const minutes = Math.floor((seconds % 3600) / 60);
            const remainder = seconds % 60;
            const countdown = [hours ? `${hours}h` : "", minutes || hours ? `${minutes}m` : "", `${remainder}s`].filter(Boolean).join(" ");
            meetingScheduleNotice.textContent = `Upcoming meeting: ${scheduledMeetingTimeText} · starts in ${countdown}.`;
        }
        function renderMeetingSchedule(schedule) {
            const nextMeetingAt = Date.parse(schedule?.effective_at);
            if (!Number.isFinite(nextMeetingAt)) {
                if (scheduledMeetingAt === null && meetingScheduleNotice.hidden) return;
                scheduledMeetingAt = null;
                scheduledMeetingTimeText = "";
                meetingScheduleNotice.hidden = true;
                return;
            }
            if (scheduledMeetingAt === nextMeetingAt && !meetingScheduleNotice.hidden) return;
            scheduledMeetingAt = nextMeetingAt;
            scheduledMeetingTimeText = meetingTimeLabel(scheduledMeetingAt);
            meetingScheduleNotice.hidden = false;
            updateMeetingScheduleCountdown();
        }
        async function refreshMeetingButtonStatus() {
            if (!startMeetingButton || checkingMeetingStatus) return;
            checkingMeetingStatus = true;
            try {
                const response = await fetch(window.getApiUrl("/.netlify/functions/livekit-status"), {
                    headers: { Accept: "application/json" },
                    cache: "no-store"
                });
                if (!response.ok) return;
                const status = await response.json();
                const participantCount = Number(status.participantCount) || 0;
                const active = status.active === true || status.ongoing === true || participantCount > 0;
                setMeetingButtonState(active);
                renderMeetingSchedule(active ? null : status.scheduled);
            } catch {
                // Keep the default or last known label; the meeting button remains available.
            } finally {
                checkingMeetingStatus = false;
            }
        }
        refreshMeetingButtonStatus();
        window.setInterval(() => {
            if (!document.hidden) refreshMeetingButtonStatus();
        }, 30000);
        window.setInterval(() => {
            if (!document.hidden) updateMeetingScheduleCountdown();
        }, 5000);
        document.addEventListener("visibilitychange", () => {
            if (!document.hidden) {
                refreshMeetingButtonStatus();
                updateMeetingScheduleCountdown();
            }
        });
        function clearManagerSession() {
            if (window.dtmClearManagerSession) {
                window.dtmClearManagerSession();
                return;
            }
            localStorage.removeItem("dtm_manager_session");
            sessionStorage.removeItem("dtm_manager_session");
            localStorage.removeItem("dtm_manager_last_page");
        }

        localStorage.setItem('active','active')
         
        "use strict";

        const SUPABASE_URL = "https://fedwjrefdabcbbklaafz.supabase.co";
        const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_wL7XncIhcH0fqjL_Mxo4Lg_U5z_2edi";
        const BUCKET_NAME = "photos";
        const MAX_VIDEO_FILE_SIZE = 5 * 1024 * 1024 * 1024;
        const MAX_FILE_SIZE = 5.5 * 1024 * 1024;
        const PHOTO_QUEUE_DB = "dtm-photo-upload-queue";
        const PHOTO_QUEUE_STORE = "pending";
        let photoQueueDbPromise;
        let photoQueueRunning = false;
        let photoBatchBusy = false;
        let photoUploadActive = false;
        let photoGalleryRefreshPending = false;
        let failedPhotoQueueCount = 0;
        let pendingPhotoGroupTitle = "";

        const supabaseClient = window.supabase?.createClient?.(
            SUPABASE_URL,
            SUPABASE_PUBLISHABLE_KEY
        ) || null;
        if (!supabaseClient) {
            const photosStatus = document.getElementById("defaults");
            const videosStatus = document.getElementById("videoDefaults");
            if (photosStatus) photosStatus.textContent = "The gallery service could not load. Please try again shortly.";
            if (videosStatus) videosStatus.textContent = "The gallery service could not load. Please try again shortly.";
            document.querySelectorAll("#tools button:not(#start-meeting-button), #tools select").forEach(control => { control.disabled = true; });
            document.getElementById("logout-button")?.addEventListener("click", () => {
                localStorage.removeItem("active");
                localStorage.removeItem("status");
                clearManagerSession();
            });
            return;
        }

        const input = document.getElementById("input");
        const uploadTitleInput = document.getElementById("uploadTitle");
        const uploadLabel = document.getElementById("uploadLabel");
        const videoUploadStatus = document.getElementById("videoUploadStatus");
        const videoProgress = document.getElementById("videoProgress");
        const videoProgressText = document.getElementById("videoProgressText");
        const photoQueueActions = document.getElementById("photoQueueActions");
        const photoQueueFailureSummary = document.getElementById("photoQueueFailureSummary");
        const retryFailedPhotosButton = document.getElementById("retryFailedPhotos");
        const clearFailedPhotosButton = document.getElementById("clearFailedPhotos");
        const thumbnailBackfillTool = document.getElementById("thumbnailBackfillTool");
        const thumbnailBackfillButton = document.getElementById("thumbnailBackfillButton");
        const thumbnailBackfillStatus = document.getElementById("thumbnailBackfillStatus");
        const container = document.getElementById("container");
        const videoContainer = document.getElementById("videoContainer");
        const photosTab = document.getElementById("photosTab");
        const videosTab = document.getElementById("videosTab");
        const sortControl = document.getElementById("sortControl");
        const viewControl = document.getElementById("viewControl");
        const sortSelect = document.getElementById("sort");
        const viewSelect = document.getElementById("view");
        const imageModal = document.getElementById("imageModal");
        const modalViewer = document.getElementById("modalViewer");
        const zoomedImage = document.getElementById("zoomedImage");
        const zoomedVideo = document.getElementById("zoomedVideo");
        const videoUnmuteButton = document.getElementById("videoUnmuteButton");
        const mediaCaption = document.getElementById("mediaCaption");
        const modalActionRail = document.getElementById("modalActionRail");
        const previousMediaButton = document.getElementById("previousMedia");
        const nextMediaButton = document.getElementById("nextMedia");
        const downloadImageButton = document.getElementById("downloadImage");
        const modalGroupLikeButton = document.getElementById("modalGroupLike");
        const modalGroupLikeCount = document.getElementById("modalGroupLikeCount");
        const modalGroupCommentsButton = document.getElementById("modalGroupComments");
        const modalGroupCommentCount = document.getElementById("modalGroupCommentCount");
        const galleryCommentDrawer = document.getElementById("galleryCommentDrawer");
        const galleryCommentGroupTitle = document.getElementById("galleryCommentGroupTitle");
        const galleryCommentList = document.getElementById("galleryCommentList");
        const galleryCommentForm = document.getElementById("galleryCommentForm");
        const galleryCommentReplyBanner = document.getElementById("galleryCommentReplyBanner");
        const galleryCommentReplyAuthor = document.getElementById("galleryCommentReplyAuthor");
        const cancelGalleryCommentReplyButton = document.getElementById("cancelGalleryCommentReply");
        const galleryCommentAuthor = document.getElementById("galleryCommentAuthor");
        const galleryCommentText = document.getElementById("galleryCommentText");
        const sendGalleryCommentButton = document.getElementById("sendGalleryComment");
        const closeGalleryCommentsButton = document.getElementById("closeGalleryComments");
        const closeButton = document.getElementById("close");
        const logoutButton = document.getElementById("logout-button");
        const great = document.getElementById("great");
        const title = document.getElementById("title");

        let galleryItems = [];
        let photosLoaded = false;
        let videoItems = [];
        let videosLoaded = false;
        let displayedGalleryItems = [];
        let viewerMediaType = "photos";
        let viewerMediaIndex = 0;
        let viewerLoadToken = 0;
        let swipeStart = null;
        let currentGroupTitle = "";
        let currentViewerItem = null;
        const groupLikeStates = new Map();
        const groupCommentCounts = new Map();
        const pendingGroupLikes = new Set();
        const photoAvailabilityCache = new Map();
        const photoChecksInProgress = new Set();
        let currentStoragePath = "";
        let currentFileName = "";
        let displayedGroupComments = [];
        let displayedCommentsKey = "";
        let replyParentId = null;
        let editingCommentId = null;
        let editingCommentDraft = "";
        let commentRequestToken = 0;
        let commentRefreshTimer = null;

        function showMessage(message, type = "") {
            if (type === "error" && window.formatFriendlyError) message = window.formatFriendlyError(message);
            let box = document.getElementById("statusMessage");
            if (!box) {
                box = document.createElement("p");
                box.id = "statusMessage";
                box.style.cssText =
                    "position:fixed;left:50%;top:15px;transform:translateX(-50%);z-index:1100;max-width:90vw;padding:10px 15px;border-radius:8px;font:13px system-ui,sans-serif;background:#222;color:#fff;text-align:center;";
                document.body.appendChild(box);
            }
            box.textContent = message;
            box.style.background =
                type === "error" ? "#6b1d1d" :
                type === "success" ? "#216e39" : "#222";
            clearTimeout(showMessage.timer);
            showMessage.timer = setTimeout(() => box.remove(), 5000);
        }

        function groupLikeKey(title) {
            return normalizeGroupTitle(title);
        }

        function getGroupLikeState(title) {
            return groupLikeStates.get(groupLikeKey(title)) || { like_count: 0, liked: false };
        }

        function paintGroupLikeButton(button, title) {
            if (!button || !title) return;
            const key = groupLikeKey(title);
            const state = getGroupLikeState(title);
            const heart = button.querySelector(".gallery-like-heart");
            const count = button.querySelector(".gallery-like-count");
            button.dataset.groupTitle = title;
            button.classList.toggle("is-liked", state.liked);
            button.classList.toggle("is-pending", pendingGroupLikes.has(key));
            button.setAttribute("aria-pressed", String(state.liked));
            button.setAttribute("aria-label", `${state.liked ? "Unlike" : "Like"} ${title}; ${state.like_count} total reactions`);
            button.disabled = pendingGroupLikes.has(key);
            if (heart) heart.textContent = state.liked ? "💚" : "♡";
            if (count) count.textContent = String(state.like_count);
        }

        function refreshGroupLikeButtons(title) {
            document.querySelectorAll(".gallery-like-button").forEach(button => {
                if (groupLikeKey(button.dataset.groupTitle) === groupLikeKey(title)) paintGroupLikeButton(button, title);
            });
        }

        function likeRequestHeaders() {
            const deviceId = String(window.dtfDeviceId || localStorage.getItem("dtf_device_id") || "").trim();
            const deviceToken = String(window.dtfDeviceToken?.() || localStorage.getItem("dtf_device_token") || "").trim();
            return {
                Accept: "application/json",
                "Content-Type": "application/json",
                "X-Device-Id": deviceId,
                "X-Device-Token": deviceToken,
                "x-dtf-device-id": deviceId,
                "x-dtf-device-token": deviceToken
            };
        }

        async function loadGroupLikes() {
            try {
                const response = await fetch(window.getApiUrl("/.netlify/functions/gallery-like"), { headers: likeRequestHeaders(), cache: "no-store" });
                const result = await response.json().catch(() => ({}));
                if (!response.ok) throw window.dtfResponseError?.(result.error || "Could not load gallery reactions.", response) || new Error("Could not load gallery reactions.");
                groupLikeStates.clear();
                for (const group of result.groups || []) {
                    const key = groupLikeKey(group.group_title);
                    if (!key) continue;
                    groupLikeStates.set(key, { like_count: Math.max(0, Number(group.like_count) || 0), liked: group.liked_by_device === true });
                }
                document.querySelectorAll(".gallery-like-button").forEach(button => paintGroupLikeButton(button, button.dataset.groupTitle));
            } catch (error) {
                console.warn("Could not load gallery group reactions:", error);
            }
        }

        function paintGroupCommentButton(title) {
            const key = groupLikeKey(title);
            const count = groupCommentCounts.get(key) || 0;
            modalGroupCommentsButton.dataset.groupTitle = title || "";
            modalGroupCommentCount.textContent = String(count);
            modalGroupCommentsButton.setAttribute("aria-label", `Comments for ${title || "this group"}; ${count} total comments`);
        }

        async function loadGroupCommentCounts() {
            try {
                const response = await fetch(window.getApiUrl("/.netlify/functions/gallery-comment"), {
                    headers: likeRequestHeaders(),
                    cache: "no-store"
                });
                const result = await response.json().catch(() => ({}));
                if (!response.ok) throw window.dtfResponseError?.(result.error || "Could not load gallery comments.", response) || new Error("Could not load gallery comments.");
                groupCommentCounts.clear();
                for (const group of result.groups || []) {
                    const key = groupLikeKey(group.group_title);
                    if (key) groupCommentCounts.set(key, Math.max(0, Number(group.comment_count) || 0));
                }
                if (currentGroupTitle) paintGroupCommentButton(currentGroupTitle);
            } catch (error) {
                console.warn("Could not load gallery group comment counts:", error);
            }
        }

        function showGalleryCommentState(message) {
            const empty = document.createElement("p");
            empty.className = "gallery-comment-empty";
            empty.textContent = message;
            galleryCommentList.replaceChildren(empty);
        }

        function normalizedCommentId(value) {
            return String(value || "").trim().toLowerCase();
        }

        function renderGalleryComments(comments) {
            galleryCommentList.replaceChildren();
            if (!comments.length) {
                showGalleryCommentState("No comments yet. Be the first to share a thought.");
                return;
            }

            const commentsByParent = new Map();
            const commentsById = new Map(comments.map(comment => [normalizedCommentId(comment.id), comment]));
            const renderedCommentIds = new Set();
            for (const comment of comments) {
                const parentId = normalizedCommentId(comment.parent_id);
                if (!parentId || !commentsById.has(parentId)) continue;
                const replies = commentsByParent.get(parentId) || [];
                replies.push(comment);
                commentsByParent.set(parentId, replies);
            }

            function makeAction(label, action, commentId) {
                const button = document.createElement("button");
                button.type = "button";
                button.dataset.commentAction = action;
                button.dataset.commentId = commentId;
                button.textContent = label;
                return button;
            }

            function makeComment(comment) {
                const normalizedId = normalizedCommentId(comment.id);
                if (renderedCommentIds.has(normalizedId)) return null;
                renderedCommentIds.add(normalizedId);
                const article = document.createElement("article");
                article.className = "gallery-comment-item";
                article.dataset.commentId = comment.id;
                const heading = document.createElement("div");
                const author = document.createElement("strong");
                author.textContent = comment.author_name || "Member";
                heading.append(author);
                if (comment.created_at) {
                    const time = document.createElement("time");
                    const date = new Date(comment.created_at);
                    if (!Number.isNaN(date.valueOf())) {
                        time.dateTime = date.toISOString();
                        time.textContent = date.toLocaleString();
                        heading.append(time);
                    }
                }
                if (comment.updated_at) {
                    const edited = document.createElement("span");
                    edited.className = "gallery-comment-edited";
                    edited.textContent = "(edited)";
                    heading.append(edited);
                }
                article.append(heading);

                if (editingCommentId === comment.id && comment.is_owner) {
                    const editor = document.createElement("div");
                    editor.className = "gallery-comment-edit";
                    const textarea = document.createElement("textarea");
                    textarea.className = "gallery-comment-edit-input";
                    textarea.maxLength = 1000;
                    textarea.value = editingCommentDraft;
                    textarea.setAttribute("aria-label", "Edit your comment");
                    const actions = document.createElement("div");
                    actions.className = "gallery-comment-edit-actions";
                    const save = makeAction("Save", "save-edit", comment.id);
                    save.className = "gallery-comment-save";
                    const cancel = makeAction("Cancel", "cancel-edit", comment.id);
                    cancel.className = "gallery-comment-cancel-edit";
                    actions.append(save, cancel);
                    editor.append(textarea, actions);
                    article.append(editor);
                } else {
                    const text = document.createElement("p");
                    text.textContent = comment.comment_text || "";
                    article.append(text);
                    const actions = document.createElement("div");
                    actions.className = "gallery-comment-actions";
                    actions.append(makeAction("Reply", "reply", comment.id));
                    if (comment.is_owner === true) {
                        actions.append(makeAction("Edit", "edit", comment.id));
                        actions.append(makeAction("Delete", "delete", comment.id));
                    }
                    article.append(actions);
                }

                const replies = commentsByParent.get(normalizedCommentId(comment.id)) || [];
                if (replies.length) {
                    const replyList = document.createElement("div");
                    replyList.className = "gallery-comment-replies";
                    for (const reply of replies) {
                        const replyNode = makeComment(reply);
                        if (replyNode) replyList.append(replyNode);
                    }
                    article.append(replyList);
                }
                return article;
            }

            for (const comment of comments) {
                const parentId = normalizedCommentId(comment.parent_id);
                if (parentId && commentsById.has(parentId)) continue;
                const commentNode = makeComment(comment);
                if (commentNode) galleryCommentList.append(commentNode);
            }
            for (const comment of comments) {
                const commentNode = makeComment(comment);
                if (commentNode) galleryCommentList.append(commentNode);
            }
            galleryCommentList.scrollTop = galleryCommentList.scrollHeight;
        }

        function setGalleryCommentReply(comment) {
            const parentId = normalizedCommentId(comment.parent_id);
            const rootComment = parentId ? displayedGroupComments.find(item => normalizedCommentId(item.id) === parentId) : comment;
            const replyTarget = rootComment || comment;
            replyParentId = replyTarget.id;
            galleryCommentReplyAuthor.textContent = replyTarget.author_name || "Member";
            galleryCommentReplyBanner.hidden = false;
            galleryCommentText.placeholder = `Reply to ${replyTarget.author_name || "Member"}...`;
            galleryCommentText.focus({ preventScroll: true });
        }

        function cancelGalleryCommentReply() {
            replyParentId = null;
            galleryCommentReplyAuthor.textContent = "";
            galleryCommentReplyBanner.hidden = true;
            galleryCommentText.placeholder = "Write a comment...";
        }

        async function mutateGalleryComment(method, commentId, values = {}) {
            const response = await fetch(window.getApiUrl("/.netlify/functions/gallery-comment"), {
                method,
                headers: likeRequestHeaders(),
                body: JSON.stringify({ commentId, ...values })
            });
            const result = await response.json().catch(() => ({}));
            if (!response.ok) throw window.dtfResponseError?.(result.error || "Could not update this comment.", response) || new Error("Could not update this comment.");
            return result;
        }

        async function loadCommentsForCurrentGroup(showLoading = false) {
            const title = currentGroupTitle;
            const key = groupLikeKey(title);
            if (!title || !key) return;
            const requestToken = ++commentRequestToken;
            if (showLoading) showGalleryCommentState("Loading group comments…");
            galleryCommentGroupTitle.textContent = title;
            try {
                const query = new URLSearchParams({ groupTitle: title });
                const response = await fetch(window.getApiUrl(`/.netlify/functions/gallery-comment?${query}`), {
                    headers: likeRequestHeaders(),
                    cache: "no-store"
                });
                const result = await response.json().catch(() => ({}));
                if (!response.ok) throw window.dtfResponseError?.(result.error || "Could not load group comments.", response) || new Error("Could not load group comments.");
                if (requestToken !== commentRequestToken || groupLikeKey(currentGroupTitle) !== key) return;
                displayedCommentsKey = key;
                displayedGroupComments = Array.isArray(result.comments) ? result.comments : [];
                if (editingCommentId && !displayedGroupComments.some(comment => comment.id === editingCommentId && comment.is_owner)) {
                    editingCommentId = null;
                    editingCommentDraft = "";
                }
                if (replyParentId && !displayedGroupComments.some(comment => normalizedCommentId(comment.id) === normalizedCommentId(replyParentId))) {
                    cancelGalleryCommentReply();
                }
                groupCommentCounts.set(key, Math.max(0, Number(result.comment_count) || 0));
                paintGroupCommentButton(title);
                if (!galleryCommentDrawer.hidden && !editingCommentId) renderGalleryComments(displayedGroupComments);
            } catch (error) {
                if (requestToken === commentRequestToken && !galleryCommentDrawer.hidden) {
                    showGalleryCommentState("Comments could not be loaded. Please try again.");
                }
                console.warn("Could not load gallery group comments:", error);
            }
        }

        function openGalleryComments() {
            if (!currentGroupTitle) return;
            galleryCommentDrawer.hidden = false;
            modalGroupCommentsButton.setAttribute("aria-expanded", "true");
            void loadCommentsForCurrentGroup(true);
            if (commentRefreshTimer) window.clearInterval(commentRefreshTimer);
            commentRefreshTimer = window.setInterval(() => {
                if (!galleryCommentDrawer.hidden && !document.hidden && !editingCommentId) void loadCommentsForCurrentGroup(false);
            }, 15000);
        }

        function closeGalleryComments() {
            commentRequestToken++;
            galleryCommentDrawer.hidden = true;
            modalGroupCommentsButton.setAttribute("aria-expanded", "false");
            if (commentRefreshTimer) window.clearInterval(commentRefreshTimer);
            commentRefreshTimer = null;
        }

        galleryCommentForm.addEventListener("submit", async event => {
            event.preventDefault();
            const title = currentGroupTitle;
            const commentText = galleryCommentText.value.trim();
            const parentId = replyParentId;
            if (!title || !commentText || sendGalleryCommentButton.disabled) return;
            sendGalleryCommentButton.disabled = true;
            try {
                const response = await fetch(window.getApiUrl("/.netlify/functions/gallery-comment"), {
                    method: "POST",
                    headers: likeRequestHeaders(),
                    body: JSON.stringify({
                        groupTitle: title,
                        authorName: galleryCommentAuthor.value.trim(),
                        commentText,
                        parent_id: parentId
                    })
                });
                const result = await response.json().catch(() => ({}));
                if (!response.ok) throw window.dtfResponseError?.(result.error || "Could not send this comment.", response) || new Error("Could not send this comment.");
                const key = groupLikeKey(title);
                const count = result.comment_count !== null && result.comment_count !== undefined && Number.isFinite(Number(result.comment_count))
                    ? Math.max(0, Number(result.comment_count))
                    : (groupCommentCounts.get(key) || 0) + 1;
                groupCommentCounts.set(key, count);
                const isStillCurrentGroup = groupLikeKey(currentGroupTitle) === key;
                if (isStillCurrentGroup) paintGroupCommentButton(title);
                if (displayedCommentsKey === key && result.comment) {
                    displayedGroupComments = [...displayedGroupComments, result.comment];
                    renderGalleryComments(displayedGroupComments);
                }
                if (isStillCurrentGroup && normalizedCommentId(replyParentId) === normalizedCommentId(parentId)) cancelGalleryCommentReply();
                if (isStillCurrentGroup && galleryCommentText.value.trim() === commentText) galleryCommentText.value = "";
                void loadCommentsForCurrentGroup(false);
            } catch (error) {
                showMessage(window.formatFriendlyError?.(error) || "Could not send this comment. Please try again.", "error");
            } finally {
                sendGalleryCommentButton.disabled = false;
            }
        });

        cancelGalleryCommentReplyButton.addEventListener("click", cancelGalleryCommentReply);
        galleryCommentList.addEventListener("input", event => {
            if (event.target instanceof Element && event.target.matches(".gallery-comment-edit-input")) {
                editingCommentDraft = event.target.value;
            }
        });
        galleryCommentList.addEventListener("click", async event => {
            if (!(event.target instanceof Element)) return;
            const button = event.target.closest("[data-comment-action]");
            if (!button) return;
            const action = button.dataset.commentAction;
            const commentId = button.dataset.commentId;
            const comment = displayedGroupComments.find(item => item.id === commentId);
            if (!comment) return;

            if (action === "reply") {
                setGalleryCommentReply(comment);
                return;
            }
            if (action === "edit" && comment.is_owner === true) {
                editingCommentId = comment.id;
                editingCommentDraft = comment.comment_text || "";
                renderGalleryComments(displayedGroupComments);
                galleryCommentList.querySelector(".gallery-comment-edit-input")?.focus({ preventScroll: true });
                return;
            }
            if (action === "cancel-edit") {
                editingCommentId = null;
                editingCommentDraft = "";
                renderGalleryComments(displayedGroupComments);
                return;
            }

            if (action === "save-edit" && comment.is_owner === true) {
                const editedGroupTitle = comment.group_title;
                const editedGroupKey = groupLikeKey(editedGroupTitle);
                const text = galleryCommentList.querySelector(`[data-comment-id="${CSS.escape(commentId)}"] .gallery-comment-edit-input`)?.value.trim() || "";
                if (!text) {
                    showMessage("Write a comment before saving.", "error");
                    return;
                }
                button.disabled = true;
                try {
                    const result = await mutateGalleryComment("PATCH", commentId, { commentText: text });
                    editingCommentId = null;
                    editingCommentDraft = "";
                    if (result.comment_count !== null && result.comment_count !== undefined) {
                        groupCommentCounts.set(editedGroupKey, Number(result.comment_count) || 0);
                        if (groupLikeKey(currentGroupTitle) === editedGroupKey) paintGroupCommentButton(editedGroupTitle);
                    }
                    if (groupLikeKey(currentGroupTitle) === editedGroupKey) await loadCommentsForCurrentGroup(false);
                    else void loadGroupCommentCounts();
                } catch (error) {
                    showMessage(window.formatFriendlyError?.(error) || "Could not edit this comment. Please try again.", "error");
                    button.disabled = false;
                }
                return;
            }

            if (action === "delete" && comment.is_owner === true) {
                if (!window.confirm("Delete this comment and its replies?")) return;
                const deletedGroupTitle = comment.group_title;
                const deletedGroupKey = groupLikeKey(deletedGroupTitle);
                button.disabled = true;
                try {
                    const result = await mutateGalleryComment("DELETE", commentId);
                    editingCommentId = null;
                    editingCommentDraft = "";
                    if (normalizedCommentId(replyParentId) === normalizedCommentId(commentId)) cancelGalleryCommentReply();
                    if (result.comment_count !== null && result.comment_count !== undefined) {
                        groupCommentCounts.set(deletedGroupKey, Number(result.comment_count) || 0);
                        if (groupLikeKey(currentGroupTitle) === deletedGroupKey) paintGroupCommentButton(deletedGroupTitle);
                    }
                    if (groupLikeKey(currentGroupTitle) === deletedGroupKey) await loadCommentsForCurrentGroup(false);
                    else void loadGroupCommentCounts();
                } catch (error) {
                    showMessage(window.formatFriendlyError?.(error) || "Could not delete this comment. Please try again.", "error");
                    button.disabled = false;
                }
            }
        });

        async function toggleGroupLike(title) {
            const key = groupLikeKey(title);
            if (!key || pendingGroupLikes.has(key)) return;
            const previous = { ...getGroupLikeState(title) };
            const optimistic = { like_count: Math.max(0, previous.like_count + (previous.liked ? -1 : 1)), liked: !previous.liked };
            groupLikeStates.set(key, optimistic);
            pendingGroupLikes.add(key);
            refreshGroupLikeButtons(title);
            try {
                const response = await fetch(window.getApiUrl("/.netlify/functions/gallery-like"), {
                    method: "POST",
                    headers: likeRequestHeaders(),
                    body: JSON.stringify({ groupTitle: title })
                });
                const result = await response.json().catch(() => ({}));
                if (!response.ok) throw window.dtfResponseError?.(result.error || "Could not update this reaction.", response) || new Error("Could not update this reaction.");
                groupLikeStates.set(groupLikeKey(result.group_title || title), {
                    like_count: Math.max(0, Number(result.like_count) || 0),
                    liked: result.liked === true
                });
            } catch (error) {
                groupLikeStates.set(key, previous);
                showMessage(window.formatFriendlyError?.(error) || "Could not update this reaction. Please try again.", "error");
            } finally {
                pendingGroupLikes.delete(key);
                refreshGroupLikeButtons(title);
            }
        }

        function bindGroupLikeButton(button, title) {
            paintGroupLikeButton(button, title);
            button.addEventListener("click", event => {
                event.preventDefault();
                event.stopPropagation();
                void toggleGroupLike(title);
            });
        }

        function switchMedia(mediaType) {
            const showVideos = mediaType === "videos";
            photosTab.setAttribute("aria-selected", String(!showVideos));
            videosTab.setAttribute("aria-selected", String(showVideos));
            sortControl.hidden = showVideos;
            viewControl.hidden = showVideos;
            container.hidden = showVideos;
            videoContainer.hidden = !showVideos;
            if (showVideos) loadVideos();
        }

        photosTab.addEventListener("click", () => switchMedia("photos"));
        videosTab.addEventListener("click", () => switchMedia("videos"));

        function requireUploadTitle() {
            const value = uploadTitleInput.value.trim();
            uploadTitleInput.setCustomValidity(value ? "" : "Enter an upload title to name this group.");
            uploadTitleInput.classList.toggle("invalid", !value);
            if (!value) {
                uploadTitleInput.reportValidity();
                uploadTitleInput.focus();
                return "";
            }
            return value;
        }

        function normalizeGroupTitle(title) {
            return String(title || "").trim().toLocaleLowerCase();
        }

        async function resolveGroupTitle(title) {
            const requestedTitle = String(title || "").trim();
            if (!photosLoaded) await loadPhotos();
            const existing = [...galleryItems, ...(videosLoaded ? videoItems : [])]
                .find(item => normalizeGroupTitle(item.group_title) === normalizeGroupTitle(requestedTitle));
            if (existing) return String(existing.group_title).trim();

            try {
                return await findQueuedPhotoGroupTitle(requestedTitle) || requestedTitle;
            } catch (error) {
                console.warn("Could not check the pending photo upload queue for a matching group:", error);
                return requestedTitle;
            }
        }

        uploadTitleInput.addEventListener("input", () => {
            uploadTitleInput.setCustomValidity("");
            uploadTitleInput.classList.remove("invalid");
        });

        uploadLabel.addEventListener("click", event => {
            if (photoBatchBusy || photoQueueRunning) {
                event.preventDefault();
                showMessage("Wait for the current photo upload batch to finish before adding more files.", "error");
                return;
            }
            if (requireUploadTitle()) {
                pendingPhotoGroupTitle = "";
                input.accept = "image/*,video/*";
                input.click();
            }
        });

        if (logoutButton) {
            logoutButton.addEventListener("click", () => {
                localStorage.removeItem("active");
                localStorage.removeItem("status");
                clearManagerSession();
            });
        }

        function loadUserStatus() {
            try {
                const savedStatus = localStorage.getItem("status");
                if (!savedStatus) {
                    title.textContent = "";
                    return;
                }
                const status = JSON.parse(savedStatus);
                if (Array.isArray(status)) {
                    const savedName = status[2] ?? status[1] ?? "";
                    title.textContent = savedName;
                    if (status[0] === "new") {
                        great.textContent = "Hey ☺️";
                        title.classList.add("new");
                    }
                }
            } catch (error) {
                console.error("Could not read saved status:", error);
                title.textContent = "";
            }
        }

        function detectYear(fileName) {
            const match = fileName.match(/\b(2024|2025|2026)\b/);
            return match ? Number(match[1]) : null;
        }

        function formatFileSize(bytes) {
            if (!Number.isFinite(bytes) || bytes <= 0) return "Unknown size";
            const units = ["B", "KB", "MB", "GB"];
            const index = Math.min(
                Math.floor(Math.log(bytes) / Math.log(1024)),
                units.length - 1
            );
            return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
        }

        function safeFileName(name) {
            return name
                .normalize("NFKD")
                .replace(/[^\w.\-]+/g, "-")
                .replace(/-+/g, "-")
                .replace(/^-|-$/g, "")
                .toLowerCase() || "image";
        }

        function getDisplayTitle(fileName) {
            return String(fileName || "").replace(/\.[^/.]+$/, "") || "Untitled photo";
        }

        function fileNameWithTitle(fileName, title) {
            const extension = String(fileName).match(/(\.[^./\\]+)$/)?.[1] || "";
            const cleanTitle = String(title || "").trim();
            if (!cleanTitle) return fileName;
            const titleWithoutExtension = extension && cleanTitle.toLowerCase().endsWith(extension.toLowerCase())
                ? cleanTitle.slice(0, -extension.length)
                : cleanTitle;
            return `${titleWithoutExtension}${extension}`;
        }

        function createStoragePath(file) {
            return `${crypto.randomUUID()}-${safeFileName(file.name)}`;
        }

        function getPublicUrl(storagePath) {
            const { data } = supabaseClient.storage
                .from(BUCKET_NAME)
                .getPublicUrl(storagePath);
            return data.publicUrl;
        }

        function getThumbnailPath(storagePath) {
            return `${storagePath}.thumb.webp`;
        }

        function getThumbnailUrl(storagePath) {
            return getPublicUrl(getThumbnailPath(storagePath));
        }

        async function optimizePhoto(file) {
            if (file.type === "image/gif" || file.type === "image/svg+xml") {
                if (file.size > MAX_FILE_SIZE) {
                    throw new Error(`${file.name} is too large to upload without changing its animation or vector format.`);
                }
                return file;
            }

            let bitmap;
            try {
                bitmap = await createImageBitmap(file);
            } catch (error) {
                throw new Error(`Could not decode ${file.name} for mobile photo optimization: ${error.message}`);
            }

            const maxDimension = 2048;
            const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
            const width = Math.max(1, Math.round(bitmap.width * scale));
            const height = Math.max(1, Math.round(bitmap.height * scale));
            const canvas = document.createElement("canvas");
            canvas.width = width;
            canvas.height = height;
            const context = canvas.getContext("2d");
            if (!context) {
                bitmap.close();
                throw new Error("Could not create an image optimization canvas.");
            }
            context.fillStyle = "#fff";
            context.fillRect(0, 0, width, height);
            context.drawImage(bitmap, 0, 0, width, height);
            bitmap.close();

            const optimized = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", 0.85));
            if (!optimized || optimized.type !== "image/jpeg") throw new Error(`Could not compress ${file.name} as JPEG.`);
            if (optimized.size > MAX_FILE_SIZE) {
                throw new Error(`${file.name} is still larger than ${formatFileSize(MAX_FILE_SIZE)} after optimization.`);
            }
            const baseName = file.name.replace(/(?:\.(?:jpe?g|png|gif|webp|heic|heif|avif|bmp))+$/i, "") || "photo";
            return new File([optimized], `${baseName}.jpg`, {
                type: "image/jpeg",
                lastModified: file.lastModified
            });
        }

        async function createThumbnail(blob) {
            if (!("createImageBitmap" in window)) {
                throw new Error("This browser cannot create thumbnails. Try a recent version of Chrome, Edge, or Firefox.");
            }

            const bitmap = await createImageBitmap(blob);
            const width = 480;
            const height = 360;
            const scale = Math.max(width / bitmap.width, height / bitmap.height);
            const cropWidth = width / scale;
            const cropHeight = height / scale;
            const cropX = (bitmap.width - cropWidth) / 2;
            const cropY = (bitmap.height - cropHeight) / 2;
            const canvas = document.createElement("canvas");
            canvas.width = width;
            canvas.height = height;

            const context = canvas.getContext("2d");
            if (!context) {
                bitmap.close();
                throw new Error("Could not create a thumbnail canvas.");
            }

            context.drawImage(bitmap, cropX, cropY, cropWidth, cropHeight, 0, 0, width, height);
            bitmap.close();

            const thumbnail = await new Promise(resolve =>
                canvas.toBlob(resolve, "image/webp", 0.68)
            );
            if (!thumbnail) throw new Error("Could not encode the thumbnail as WebP.");
            return thumbnail;
        }

        function waitForVideoEvent(video, readyEvent, timeoutMs = 15000, isReady = () => false, trigger = null) {
            return new Promise((resolve, reject) => {
                let timeout;
                const cleanup = () => {
                    clearTimeout(timeout);
                    video.removeEventListener(readyEvent, onReady);
                    video.removeEventListener("error", onError);
                };
                const onReady = () => {
                    cleanup();
                    resolve();
                };
                const onError = () => {
                    cleanup();
                    reject(new Error("This video format could not be previewed in this browser."));
                };
                timeout = setTimeout(() => {
                    cleanup();
                    reject(new Error("Timed out while preparing the video preview."));
                }, timeoutMs);
                if (isReady()) {
                    cleanup();
                    resolve();
                    return;
                }
                video.addEventListener(readyEvent, onReady, { once: true });
                video.addEventListener("error", onError, { once: true });
                try { trigger?.(); }
                catch (error) {
                    cleanup();
                    reject(error);
                }
            });
        }

        async function createVideoThumbnailFromSource(source, crossOrigin = false) {
            const video = document.createElement("video");
            video.preload = "auto";
            video.muted = true;
            video.playsInline = true;
            if (crossOrigin) video.crossOrigin = "anonymous";
            let duration = null;

            try {
                const metadataReady = waitForVideoEvent(
                    video,
                    "loadedmetadata",
                    15000,
                    () => video.readyState >= HTMLMediaElement.HAVE_METADATA
                );
                video.src = source;
                video.load();
                await metadataReady;
                if (Number.isFinite(video.duration) && video.duration > 0) duration = video.duration;
                await waitForVideoEvent(
                    video,
                    "loadeddata",
                    15000,
                    () => video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
                );

                const targetTime = Number.isFinite(duration) && duration > 0
                    ? Math.min(1, duration * 0.1)
                    : 0;
                if (targetTime > 0) {
                    await waitForVideoEvent(video, "seeked", 15000, () => false, () => {
                        video.currentTime = targetTime;
                    });
                    await waitForVideoEvent(
                        video,
                        "loadeddata",
                        15000,
                        () => video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
                    );
                }

                if (!video.videoWidth || !video.videoHeight) {
                    throw new Error("The video has no previewable frame.");
                }

                const width = 480;
                const height = 270;
                const scale = Math.max(width / video.videoWidth, height / video.videoHeight);
                const cropWidth = width / scale;
                const cropHeight = height / scale;
                const canvas = document.createElement("canvas");
                canvas.width = width;
                canvas.height = height;
                const context = canvas.getContext("2d");
                if (!context) throw new Error("Could not create a video preview canvas.");

                context.drawImage(
                    video,
                    (video.videoWidth - cropWidth) / 2,
                    (video.videoHeight - cropHeight) / 2,
                    cropWidth,
                    cropHeight,
                    0,
                    0,
                    width,
                    height
                );

                const thumbnail = await new Promise(resolve => canvas.toBlob(resolve, "image/webp", 0.82));
                if (!thumbnail) throw new Error("Could not encode the video preview.");
                return { thumbnail, duration };
            } catch (error) {
                if (!Number.isFinite(duration) && Number.isFinite(video.duration) && video.duration > 0) {
                    duration = video.duration;
                }
                error.videoDuration = duration;
                throw error;
            } finally {
                video.pause();
                video.removeAttribute("src");
                video.load();
            }
        }

        async function createVideoThumbnail(file) {
            const objectUrl = URL.createObjectURL(file);
            try {
                const result = await createVideoThumbnailFromSource(objectUrl);
                return result.thumbnail;
            } finally {
                URL.revokeObjectURL(objectUrl);
            }
        }

        async function sha256File(file) {
            const buffer = await file.arrayBuffer();
            const hashBuffer = await crypto.subtle.digest("SHA-256", buffer);
            return Array.from(new Uint8Array(hashBuffer))
                .map(byte => byte.toString(16).padStart(2, "0"))
                .join("");
        }

        async function findExistingByHash(fileHash) {
            const { data, error } = await supabaseClient
                .from("photos")
                .select("id, file_name, group_title, storage_path, uploaded_by, created_at, file_hash")
                .eq("file_hash", fileHash)
                .maybeSingle();

            if (error) throw new Error(`Duplicate check failed: ${error.message}`);
            return data;
        }

        async function isStorageObjectAvailable(storagePath) {
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 10000);
            try {
                const response = await fetch(getPublicUrl(storagePath), {
                    method: "HEAD",
                    cache: "no-store",
                    signal: controller.signal
                });
                return response.ok ? true : response.status >= 500 ? null : false;
            } catch (error) {
                console.warn("Could not verify photo storage object:", storagePath, error);
                return null;
            } finally {
                clearTimeout(timeout);
            }
        }

        async function validatePhotoCardsAfterRender() {
            const cards = Array.from(container.querySelectorAll(".gallery-item[data-storage-path]"));
            const targets = cards.filter(card => {
                const path = card.dataset.storagePath;
                if (!path || photoAvailabilityCache.has(path) || photoChecksInProgress.has(path)) return false;
                photoChecksInProgress.add(path);
                return true;
            });
            let nextIndex = 0;

            const worker = async () => {
                while (nextIndex < targets.length) {
                    const card = targets[nextIndex++];
                    const path = card.dataset.storagePath;
                    const available = await isStorageObjectAvailable(path);
                    photoChecksInProgress.delete(path);
                    if (available === null) continue;
                    photoAvailabilityCache.set(path, available);
                    if (available) continue;

                    galleryItems = galleryItems.filter(item => item.storage_path !== path);
                    displayedGalleryItems = displayedGalleryItems.filter(item => item.storage_path !== path);
                    for (const matchingCard of container.querySelectorAll(".gallery-item[data-storage-path]")) {
                        if (matchingCard.dataset.storagePath === path) {
                            const group = matchingCard.closest(".media-group");
                            matchingCard.remove();
                            if (group && !group.querySelector(".gallery-item")) group.remove();
                        }
                    }
                }
            };

            await Promise.all(Array.from({ length: Math.min(2, targets.length) }, worker));
            if (!container.querySelector(".gallery-item") && galleryItems.length === 0) {
                renderGallery([]);
            }
        }

        async function loadPhotos() {
            container.innerHTML = '<p id="defaults">Loading photos...</p>';

            const { data, error } = await supabaseClient
                .from("photos")
                .select("id, file_name, group_title, storage_path, uploaded_by, created_at, file_hash, file_size")
                .order("created_at", { ascending: false });

            if (error) {
                console.error("Could not load photos:", error);
                renderGallery([]);
                showMessage(`Could not load photos: ${error.message}`, "error");
                return;
            }

            galleryItems = (data || []).map(record => ({
                ...record,
                url: getPublicUrl(record.storage_path),
                thumbnailUrl: getThumbnailUrl(record.storage_path),
                year: detectYear(record.file_name)
            }));
            photosLoaded = true;

            sortGallery(sortSelect.value);
        }

        function flushPendingPhotoGalleryRefresh() {
            if (!photoGalleryRefreshPending || photoBatchBusy || photoQueueRunning) return;
            photoGalleryRefreshPending = false;
            void loadPhotos().catch(error => {
                console.error("Could not refresh photos after background uploads:", error);
            });
        }

        function requestPhotoGalleryRefresh() {
            photoGalleryRefreshPending = true;
            flushPendingPhotoGalleryRefresh();
        }

        const imageObserver = "IntersectionObserver" in window
            ? new IntersectionObserver((entries, observer) => {
                entries.forEach(entry => {
                    if (!entry.isIntersecting) return;
                    const img = entry.target;
                    img.src = img.dataset.thumbnailUrl;
                    img.removeAttribute("data-thumbnail-url");
                    observer.unobserve(img);
                });
            }, { rootMargin: "200px 0px" })
            : null;

        function createImageElement(item) {
            const displayTitle = getDisplayTitle(item.file_name);
            const wrapper = document.createElement("div");
            wrapper.className = "gallery-item";
            wrapper.dataset.storagePath = item.storage_path;

            const frame = document.createElement("div");
            frame.className = "image-frame";

            const img = document.createElement("img");
            img.alt = displayTitle;
            img.className = "gallery-image";
            img.loading = "lazy";
            img.decoding = "async";
            img.title = displayTitle;
            img.dataset.thumbnailUrl = item.thumbnailUrl || getThumbnailUrl(item.storage_path);
            frame.setAttribute("role", "button");
            frame.setAttribute("tabindex", "0");
            frame.setAttribute("aria-label", `Open ${displayTitle} in full size`);
            frame.addEventListener("click", () => openMediaViewer("photos", item));
            frame.addEventListener("keydown", event => {
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    openMediaViewer("photos", item);
                }
            });

            img.addEventListener("error", () => {
                if (img.dataset.fallbackAttempted !== "true") {
                    img.dataset.fallbackAttempted = "true";
                    img.src = item.url;
                    return;
                }
                const group = wrapper.closest(".media-group");
                galleryItems = galleryItems.filter(photo => photo.storage_path !== item.storage_path);
                displayedGalleryItems = displayedGalleryItems.filter(photo => photo.storage_path !== item.storage_path);
                wrapper.remove();
                if (group && !group.querySelector(".gallery-item")) group.remove();
                if (!container.querySelector(".gallery-item") && galleryItems.length === 0) renderGallery([]);
            });

            const info = document.createElement("div");
            info.className = "file-info";

            const name = document.createElement("div");
            name.textContent = displayTitle;

            const meta = document.createElement("div");
            meta.className = "file-meta";
            meta.textContent = item.file_size
                ? formatFileSize(Number(item.file_size))
                : "";

            info.append(name, meta);
            frame.appendChild(img);
            if (imageObserver) imageObserver.observe(img);
            else img.src = img.dataset.thumbnailUrl;
            wrapper.append(frame, info);

            return wrapper;
        }

        function groupItemsByUploadTitle(items) {
            const groups = new Map();
            items.forEach(item => {
                const title = String(item.group_title || "").trim() || "Untitled uploads";
                const key = title.toLowerCase();
                if (!groups.has(key)) groups.set(key, { title, items: [] });
                groups.get(key).items.push(item);
            });
            return Array.from(groups.values(), group => [group.title, group.items]);
        }

        function closeMediaGroupMenus(except = null) {
            document.querySelectorAll(".media-group.menu-open").forEach(group => {
                if (group === except) return;
                group.classList.remove("menu-open");
                const trigger = group.querySelector(".media-group-actions-trigger");
                const menu = group.querySelector(".media-group-actions-menu");
                trigger?.setAttribute("aria-expanded", "false");
                if (menu) menu.hidden = true;
            });
        }

        document.addEventListener("click", event => {
            if (!event.target.closest(".media-group-actions")) closeMediaGroupMenus();
        });
        document.addEventListener("keydown", event => {
            if (event.key !== "Escape") return;
            const openGroup = document.querySelector(".media-group.menu-open");
            if (!openGroup) return;
            event.preventDefault();
            const trigger = openGroup.querySelector(".media-group-actions-trigger");
            closeMediaGroupMenus();
            trigger?.focus();
        });

        async function renameMediaGroup(oldTitle) {
            if (!managerSessionToken) {
                showMessage("A manager sign-in is required to rename a gallery group.", "error");
                return;
            }
            const enteredTitle = window.prompt("Rename this entire group:", oldTitle);
            if (enteredTitle === null) return;
            const newTitle = enteredTitle.trim();
            if (!newTitle || newTitle.length > 255) {
                showMessage("Enter a group name between 1 and 255 characters.", "error");
                return;
            }
            if (newTitle === oldTitle) return;

            try {
                const response = await fetch(window.getApiUrl("/.netlify/functions/gallery-group-rename"), {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ oldTitle, newTitle, sessionToken: managerSessionToken })
                });
                const result = await response.json().catch(() => ({}));
                if (!response.ok) throw window.dtfResponseError(result.error || `Group rename failed (${response.status}).`, response);
                const matchesGroup = item => normalizeGroupTitle(item.group_title) === normalizeGroupTitle(oldTitle);
                galleryItems = galleryItems.map(item => matchesGroup(item) ? { ...item, group_title: newTitle } : item);
                videoItems = videoItems.map(item => matchesGroup(item) ? { ...item, group_title: newTitle } : item);
                sortGallery(sortSelect.value);
                if (videosLoaded) renderVideos(videoItems);
                showMessage(`Renamed “${oldTitle}” to “${newTitle}” across ${result.photos || 0} photos and ${result.videos || 0} videos.`, "success");
            } catch (error) {
                console.error("Could not rename gallery group:", error);
                showMessage(`Could not rename this group: ${error.message}`, "error");
            }
        }

        function createMediaGroup(title, countLabel, mediaType) {
            const group = document.createElement("details");
            group.className = `media-group ${mediaType}-group`;
            group.open = true;

            const summary = document.createElement("summary");
            summary.className = "media-group-summary";
            const name = document.createElement("span");
            name.textContent = title;
            const count = document.createElement("span");
            count.className = "media-group-count";
            count.textContent = countLabel;
            summary.append(name, count);
            const likeButton = document.createElement("button");
            likeButton.type = "button";
            likeButton.className = "gallery-like-button gallery-group-like";
            likeButton.setAttribute("aria-pressed", "false");
            const likeHeart = document.createElement("span");
            likeHeart.className = "gallery-like-heart";
            likeHeart.setAttribute("aria-hidden", "true");
            const likeCount = document.createElement("span");
            likeCount.className = "gallery-like-count";
            likeButton.append(likeHeart, likeCount);
            bindGroupLikeButton(likeButton, title);
            const actions = document.createElement("div");
            actions.className = "media-group-actions";
            const menuButton = document.createElement("button");
            menuButton.type = "button";
            menuButton.className = "media-group-actions-trigger";
            menuButton.textContent = "⋮";
            menuButton.title = "Group actions";
            menuButton.setAttribute("aria-label", "Group actions");
            menuButton.setAttribute("aria-haspopup", "menu");
            menuButton.setAttribute("aria-expanded", "false");
            const menu = document.createElement("div");
            menu.className = "media-group-actions-menu";
            menu.setAttribute("role", "menu");
            menu.hidden = true;
            const addImages = document.createElement("button");
            addImages.type = "button";
            addImages.setAttribute("role", "menuitem");
            addImages.textContent = "Add images";
            const rename = document.createElement("button");
            rename.type = "button";
            rename.setAttribute("role", "menuitem");
            rename.textContent = "Rename";
            menu.append(addImages, rename);
            actions.append(menuButton, menu);
            menuButton.addEventListener("click", event => {
                event.preventDefault();
                event.stopPropagation();
                const willOpen = menu.hidden;
                closeMediaGroupMenus(group);
                menu.hidden = !willOpen;
                menuButton.setAttribute("aria-expanded", String(willOpen));
                group.classList.toggle("menu-open", willOpen);
            });
            addImages.addEventListener("click", event => {
                event.preventDefault();
                event.stopPropagation();
                closeMediaGroupMenus();
                if (photoBatchBusy || photoQueueRunning) return;
                pendingPhotoGroupTitle = title;
                input.accept = "image/*";
                input.click();
            });
            rename.addEventListener("click", event => {
                event.preventDefault();
                event.stopPropagation();
                closeMediaGroupMenus();
                void renameMediaGroup(title);
            });
            summary.append(likeButton, actions);

            const content = document.createElement("div");
            content.className = "media-group-items";
            group.append(summary, content);
            return { group, content };
        }

        function populateMediaGroup(content, items, createCard) {
            const initialCount = Math.min(5, items.length);
            let renderedCount = initialCount;
            for (let index = 0; index < initialCount; index++) {
                content.appendChild(createCard(items[index]));
            }
            if (items.length <= initialCount) return;

            const moreButton = document.createElement("button");
            moreButton.type = "button";
            moreButton.className = "media-group-more";
            moreButton.setAttribute("aria-expanded", "false");
            const action = document.createElement("span");
            const count = document.createElement("span");
            count.className = "media-group-more-count";

            const updateButton = () => {
                const allRendered = renderedCount >= items.length;
                action.textContent = allRendered ? "Show less" : "See more";
                count.textContent = allRendered ? "" : `+${items.length - renderedCount} more`;
                moreButton.setAttribute("aria-expanded", String(allRendered));
            };

            moreButton.addEventListener("click", () => {
                if (renderedCount >= items.length) {
                    content.querySelectorAll(".media-group-extra").forEach(card => card.remove());
                    renderedCount = initialCount;
                } else {
                    const nextEnd = window.matchMedia("(min-width: 769px)").matches
                        ? items.length
                        : Math.min(renderedCount + 5, items.length);
                    for (let index = renderedCount; index < nextEnd; index++) {
                        const card = createCard(items[index]);
                        card.classList.add("media-group-extra");
                        content.insertBefore(card, moreButton);
                    }
                    renderedCount = nextEnd;
                    if (content.closest("#container")) window.setTimeout(validatePhotoCardsAfterRender, 0);
                }
                updateButton();
            });
            moreButton.append(action, count);
            updateButton();
            content.appendChild(moreButton);
        }

        function renderGallery(items) {
            if (imageObserver) imageObserver.disconnect();
            displayedGalleryItems = [...items];
            container.replaceChildren();

            if (items.length === 0) {
                const empty = document.createElement("p");
                empty.id = "defaults";
                empty.textContent = galleryItems.length ? "Nothing to show..." : "No available photos.";
                container.appendChild(empty);
                return;
            }

            for (const [groupTitle, groupItems] of groupItemsByUploadTitle(items)) {
                const mediaGroup = createMediaGroup(
                    groupTitle,
                    `${groupItems.length} photo${groupItems.length === 1 ? "" : "s"}`,
                    "photo"
                );
                populateMediaGroup(mediaGroup.content, groupItems, createImageElement);
                container.appendChild(mediaGroup.group);
            }
            applyView(viewSelect.value);
            window.setTimeout(validatePhotoCardsAfterRender, 0);
        }

        function sortGallery(sortType) {
            const sorted = [...galleryItems];

            if (sortType === "new") {
                sorted.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
            } else if (sortType === "older") {
                sorted.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
            } else if (sortType === "size") {
                sorted.sort((a, b) => Number(b.file_size || 0) - Number(a.file_size || 0));
            }

            renderGallery(sorted);
        }

        async function loadVideos() {
            videoContainer.innerHTML = '<p class="gallery-empty">Loading videos...</p>';

            const { data, error } = await supabaseClient
                .from("videos")
                .select("id, title, group_title, file_key, thumbnail_path, created_at")
                .order("created_at", { ascending: false });

            if (error) {
                console.error("Could not load videos:", error);
                renderVideos([]);
                const empty = videoContainer.querySelector(".gallery-empty");
                if (empty) empty.textContent = "The gallery database setup is not ready yet. Apply supabase/gallery-groups.sql, then reload this page.";
                return false;
            }

            const records = data || [];
            videoItems = records;
            videosLoaded = true;
            renderVideos(videoItems);
            return true;
        }

        const playableVideoUrls = new Map();
        const pendingVideoUrlRequests = new Map();
        const videoDurations = new Map();
        const automaticThumbnailJobs = new Set();
        const pendingThumbnailJobs = new Map();
        const thumbnailQueue = [];
        let thumbnailQueueRunning = false;

        async function getPlayableVideoUrl(fileKey) {
            const cached = playableVideoUrls.get(fileKey);
            if (cached && cached.expiresAt > Date.now()) return cached.url;
            if (pendingVideoUrlRequests.has(fileKey)) return pendingVideoUrlRequests.get(fileKey);

            const request = (async () => {
                const response = await fetch(`${SUPABASE_URL}/functions/v1/get-upload-url`, {
                    method: "POST",
                    headers: {
                        apikey: SUPABASE_PUBLISHABLE_KEY,
                        "Content-Type": "application/json"
                    },
                    body: JSON.stringify({ action: "watch", fileKey })
                });
                const result = await response.json().catch(() => ({}));
                if (!response.ok) throw window.dtfResponseError(result.error || `Could not prepare playback (${response.status}).`, response);
                if (typeof result.watchUrl !== "string" || !result.watchUrl) {
                    throw new Error("The video playback URL was empty.");
                }
                playableVideoUrls.set(fileKey, {
                    url: result.watchUrl,
                    expiresAt: Date.now() + (3.5 * 60 * 60 * 1000)
                });
                return result.watchUrl;
            })();

            pendingVideoUrlRequests.set(fileKey, request);
            try {
                return await request;
            } finally {
                if (pendingVideoUrlRequests.get(fileKey) === request) {
                    pendingVideoUrlRequests.delete(fileKey);
                }
            }
        }

        async function getVideoDownloadUrl(fileKey, fileName) {
            const response = await fetch(`${SUPABASE_URL}/functions/v1/get-upload-url`, {
                method: "POST",
                headers: { apikey: SUPABASE_PUBLISHABLE_KEY, "Content-Type": "application/json" },
                body: JSON.stringify({ action: "download", fileKey, fileName })
            });
            const result = await response.json().catch(() => ({}));
            if (!response.ok) throw window.dtfResponseError(result.error || `Could not prepare download (${response.status}).`, response);
            if (typeof result.downloadUrl !== "string" || !result.downloadUrl) throw new Error("The video download URL was empty.");
            return result.downloadUrl;
        }

        function formatVideoDuration(duration) {
            if (!Number.isFinite(duration) || duration < 0) return "--:--";
            const totalSeconds = Math.floor(duration);
            const seconds = String(totalSeconds % 60).padStart(2, "0");
            const minutes = Math.floor(totalSeconds / 60);
            if (minutes >= 60) {
                return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${seconds}`;
            }
            return `${String(minutes).padStart(2, "0")}:${seconds}`;
        }

        function updateVideoPreviewDisplay(videoId, thumbnailPath = null, duration = null, state = "fallback") {
            const id = String(videoId);
            if (Number.isFinite(duration) && duration > 0) videoDurations.set(id, duration);
            const knownDuration = Number.isFinite(duration) ? duration : videoDurations.get(id);

            for (const item of videoItems) {
                if (String(item.id) === id && thumbnailPath) item.thumbnail_path = thumbnailPath;
            }
            videoContainer.querySelectorAll(".video-item").forEach(wrapper => {
                if (wrapper.dataset.videoId !== id) return;
                const player = wrapper.querySelector("video");
                const badge = wrapper.querySelector(".video-preview-badge");
                const badgeText = badge?.querySelector("span");
                if (!badge || !badgeText) return;

                if (thumbnailPath) {
                    player.poster = getPublicUrl(thumbnailPath);
                    badge.hidden = true;
                    return;
                }

                player.removeAttribute("poster");
                badge.dataset.state = state;
                badgeText.textContent = state === "pending" ? "Preparing preview…" : formatVideoDuration(knownDuration);
                badge.hidden = false;
            });
        }

        async function saveVideoThumbnail(item, thumbnail) {
            const thumbnailPath = `video-thumbnails/${crypto.randomUUID()}.webp`;
            const { error: uploadError } = await supabaseClient.storage
                .from(BUCKET_NAME)
                .upload(thumbnailPath, thumbnail, {
                    cacheControl: "31536000",
                    contentType: "image/webp",
                    upsert: false
                });
            if (uploadError) throw new Error(`Thumbnail upload failed: ${uploadError.message}`);

            let update;
            try {
                update = await supabaseClient
                    .from("videos")
                    .update({ thumbnail_path: thumbnailPath })
                    .eq("id", item.id)
                    .is("thumbnail_path", null)
                    .select("id, thumbnail_path")
                    .maybeSingle();
            } catch (error) {
                await supabaseClient.storage.from(BUCKET_NAME).remove([thumbnailPath]).catch(() => {});
                throw error;
            }

            if (update.error) {
                await supabaseClient.storage.from(BUCKET_NAME).remove([thumbnailPath]).catch(() => {});
                throw new Error(`Could not save the video thumbnail record: ${update.error.message}`);
            }
            if (!update.data?.thumbnail_path) {
                await supabaseClient.storage.from(BUCKET_NAME).remove([thumbnailPath]).catch(() => {});
                const { data: current, error: readError } = await supabaseClient
                    .from("videos")
                    .select("thumbnail_path")
                    .eq("id", item.id)
                    .maybeSingle();
                if (readError || !current?.thumbnail_path) {
                    throw new Error("The video thumbnail was generated but its record could not be updated.");
                }
                updateVideoPreviewDisplay(item.id, current.thumbnail_path);
                return current.thumbnail_path;
            }

            updateVideoPreviewDisplay(item.id, update.data.thumbnail_path);
            return update.data.thumbnail_path;
        }

        async function generateVideoThumbnail(item, maxAttempts = 2) {
            const id = String(item.id);
            let duration = videoDurations.get(id) ?? null;
            for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                try {
                    const playbackUrl = await getPlayableVideoUrl(item.file_key);
                    const result = await createVideoThumbnailFromSource(playbackUrl, true);
                    if (Number.isFinite(result.duration) && result.duration > 0) {
                        duration = result.duration;
                        videoDurations.set(id, duration);
                    }
                    await saveVideoThumbnail(item, result.thumbnail);
                    return { ok: true, duration };
                } catch (error) {
                    if (Number.isFinite(error.videoDuration) && error.videoDuration > 0) {
                        duration = error.videoDuration;
                        videoDurations.set(id, duration);
                    }
                    console.warn(`Video thumbnail attempt ${attempt}/${maxAttempts} failed for ${item.title || item.id}:`, error);
                }
            }
            return { ok: false, duration };
        }

        function processThumbnailQueue() {
            if (thumbnailQueueRunning) return;
            thumbnailQueueRunning = true;
            void (async () => {
                while (thumbnailQueue.length) {
                    const job = thumbnailQueue.shift();
                    const id = String(job.item.id);
                    updateVideoPreviewDisplay(id, null, videoDurations.get(id), "pending");
                    const result = await generateVideoThumbnail(job.item, job.maxAttempts);
                    if (!result.ok) updateVideoPreviewDisplay(id, null, result.duration, "fallback");
                    job.resolve(result);
                    if (pendingThumbnailJobs.get(id) === job.promise) pendingThumbnailJobs.delete(id);
                }
                thumbnailQueueRunning = false;
            })().catch(error => {
                console.error("Video thumbnail queue failed:", error);
                thumbnailQueueRunning = false;
            });
        }

        function queueVideoThumbnail(item, maxAttempts = 2) {
            if (item.thumbnail_path) return Promise.resolve({ ok: true, duration: videoDurations.get(String(item.id)) ?? null });
            const id = String(item.id);
            const pending = pendingThumbnailJobs.get(id);
            if (pending) return pending;

            let resolve;
            const promise = new Promise(done => { resolve = done; });
            pendingThumbnailJobs.set(id, promise);
            thumbnailQueue.push({ item, maxAttempts, promise, resolve });
            updateVideoPreviewDisplay(id, null, videoDurations.get(id), "pending");
            processThumbnailQueue();
            return promise;
        }

        function scheduleAutomaticThumbnails(items) {
            for (const item of items) {
                const id = String(item.id);
                if (item.thumbnail_path || automaticThumbnailJobs.has(id)) continue;
                automaticThumbnailJobs.add(id);
                void queueVideoThumbnail(item, 2);
            }
        }

        async function verifyManagerSessionForBackfill() {
            const sessionToken = managerSessionToken;
            if (!sessionToken || !thumbnailBackfillTool || !thumbnailBackfillButton) return;
            try {
                const response = await fetch(window.getApiUrl("/.netlify/functions/site-admin"), {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ action: "manager-state", sessionToken })
                });
                if (response.ok) thumbnailBackfillTool.hidden = false;
            } catch (error) {
                console.warn("Could not verify manager session for thumbnail backfill:", error);
            }
        }

        if (thumbnailBackfillButton) {
            thumbnailBackfillButton.addEventListener("click", async () => {
                const sessionToken = managerSessionToken;
                if (!sessionToken) {
                    thumbnailBackfillTool.hidden = true;
                    return;
                }

                thumbnailBackfillButton.disabled = true;
                let completed = 0;
                let generated = 0;
                let failed = 0;
                try {
                    const sessionCheck = await fetch(window.getApiUrl("/.netlify/functions/site-admin"), {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ action: "manager-state", sessionToken })
                    });
                    if (!sessionCheck.ok) {
                        thumbnailBackfillTool.hidden = true;
                        throw new Error("The manager session is no longer active. Sign in again to use this temporary tool.");
                    }

                    if (!videosLoaded) {
                        thumbnailBackfillStatus.textContent = "Loading video list…";
                        const loaded = await loadVideos();
                        if (!loaded) throw new Error("Could not load the video list for thumbnail backfill.");
                    }

                    const missing = videoItems.filter(item => !item.thumbnail_path);
                    if (!missing.length) {
                        thumbnailBackfillStatus.textContent = "No videos are missing thumbnails.";
                        return;
                    }

                    for (const item of missing) {
                        thumbnailBackfillStatus.textContent = `Generating ${completed + 1}/${missing.length}: ${item.title || "Untitled video"}`;
                        const currentJob = pendingThumbnailJobs.get(String(item.id));
                        if (currentJob) await currentJob;
                        const result = item.thumbnail_path
                            ? { ok: true }
                            : await queueVideoThumbnail(item, 2);
                        if (result.ok && item.thumbnail_path) generated++;
                        else if (!item.thumbnail_path) failed++;
                        completed++;
                    }
                    thumbnailBackfillStatus.textContent = `${generated} generated; ${failed} could not be generated.`;
                } catch (error) {
                    thumbnailBackfillStatus.textContent = window.formatFriendlyError(error) || "Thumbnail backfill failed.";
                } finally {
                    thumbnailBackfillButton.disabled = false;
                }
            });
        }

        void verifyManagerSessionForBackfill();

        function hideVideoCard(item, wrapper) {
            const group = wrapper.closest(".media-group");
            wrapper.remove();
            videoItems = videoItems.filter(video => video.id !== item.id);
            if (group && !group.querySelector(".video-item")) group.remove();
        }

        function renderVideos(items) {
            videoContainer.replaceChildren();

            if (!items.length) {
                const empty = document.createElement("p");
                empty.className = "gallery-empty";
                empty.textContent = "No videos yet. Upload a video to add it here.";
                videoContainer.appendChild(empty);
                return;
            }

            for (const [groupTitle, groupItems] of groupItemsByUploadTitle(items)) {
                const mediaGroup = createMediaGroup(
                    groupTitle,
                    `${groupItems.length} video${groupItems.length === 1 ? "" : "s"}`,
                    "video"
                );

                populateMediaGroup(mediaGroup.content, groupItems, item => {
                    const wrapper = document.createElement("div");
                    wrapper.className = "gallery-item video-item";
                    wrapper.dataset.videoId = item.id;

                    const frame = document.createElement("div");
                    frame.className = "video-frame";

                    const player = document.createElement("video");
                    player.controls = false;
                    player.playsInline = true;
                    player.title = item.title || "Drama Team video";
                    player.preload = "none";
                    if (item.thumbnail_path) player.poster = getPublicUrl(item.thumbnail_path);

                    const previewBadge = document.createElement("div");
                    previewBadge.className = "video-preview-badge";
                    previewBadge.dataset.state = item.thumbnail_path ? "ready" : "pending";
                    previewBadge.hidden = Boolean(item.thumbnail_path);
                    const previewBadgeText = document.createElement("span");
                    previewBadgeText.textContent = item.thumbnail_path
                        ? ""
                        : videoDurations.has(String(item.id))
                            ? formatVideoDuration(videoDurations.get(String(item.id)))
                            : "Preparing preview…";
                    previewBadge.append(previewBadgeText);

                    player.addEventListener("error", () => {
                        hideVideoCard(item, wrapper);
                        if (!videoItems.length) {
                            const empty = document.createElement("p");
                            empty.className = "gallery-empty";
                            empty.textContent = "No available videos. Missing or unsupported files have been hidden.";
                            videoContainer.replaceChildren(empty);
                        }
                    }, { once: true });

                    const info = document.createElement("div");
                    info.className = "file-info";
                    const name = document.createElement("div");
                    name.textContent = item.title || "Untitled video";
                    const meta = document.createElement("div");
                    meta.className = "file-meta";
                    meta.textContent = new Date(item.created_at).toLocaleDateString();

                    const loadButton = document.createElement("button");
                    loadButton.type = "button";
                    loadButton.className = "video-load-button";
                    loadButton.textContent = "▶";
                    loadButton.setAttribute("aria-label", `Play ${item.title || "video"}`);
                    loadButton.title = `Play ${item.title || "video"}`;
                    loadButton.addEventListener("click", async () => {
                        loadButton.disabled = true;
                        loadButton.textContent = "…";
                        loadButton.setAttribute("aria-label", `Loading ${item.title || "video"}`);
                        try {
                            const url = await getPlayableVideoUrl(item.file_key);
                            if (!wrapper.isConnected) return;
                            player.src = url;
                            player.controls = true;
                            player.load();
                            loadButton.remove();
                            player.play().catch(() => {});
                        } catch (error) {
                            console.error("Could not load video:", error);
                            loadButton.disabled = false;
                            loadButton.textContent = "▶";
                            loadButton.setAttribute("aria-label", `Retry ${item.title || "video"}`);
                            loadButton.title = `Retry ${item.title || "video"}`;
                            showMessage("Could not load this video. Please try again.", "error");
                        }
                    });

                    let lastTouchTapAt = 0;
                    let touchStart = null;
                    const openViewer = () => {
                        if (imageModal.classList.contains("hidden")) openMediaViewer("videos", item);
                    };
                    loadButton.addEventListener("click", event => {
                        if (!window.matchMedia("(max-width: 768px)").matches) return;
                        event.preventDefault();
                        event.stopImmediatePropagation();
                        openViewer();
                    }, { capture: true });
                    frame.addEventListener("dblclick", event => {
                        if (event.target.closest("button")) return;
                        event.preventDefault();
                        openViewer();
                    });
                    frame.addEventListener("pointerdown", event => {
                        if (event.pointerType !== "touch" || event.target.closest("button")) return;
                        touchStart = { x: event.clientX, y: event.clientY, at: performance.now() };
                    });
                    frame.addEventListener("pointerup", event => {
                        if (event.pointerType !== "touch" || !touchStart) return;
                        const start = touchStart;
                        touchStart = null;
                        const moved = Math.hypot(event.clientX - start.x, event.clientY - start.y) > 18;
                        if (moved || performance.now() - start.at > 500 || event.target.closest("button")) return;
                        if (window.matchMedia("(max-width: 768px)").matches) {
                            event.preventDefault();
                            openViewer();
                            return;
                        }
                        const now = performance.now();
                        if (now - lastTouchTapAt <= 400) {
                            lastTouchTapAt = 0;
                            event.preventDefault();
                            openViewer();
                        } else lastTouchTapAt = now;
                    });

                    frame.append(player, previewBadge, loadButton);
                    info.append(name, meta);
                    wrapper.append(frame, info);
                    return wrapper;
                });
                videoContainer.appendChild(mediaGroup.group);
            }
            scheduleAutomaticThumbnails(items);
        }

        function requestVideoUploadUrl(file, title, groupTitle) {
            return fetch(`${SUPABASE_URL}/functions/v1/get-upload-url`, {
                method: "POST",
                headers: {
                    apikey: SUPABASE_PUBLISHABLE_KEY,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    action: "upload",
                    fileName: file.name,
                    fileType: file.type,
                    fileSize: file.size,
                    title,
                    groupTitle
                })
            }).then(async response => {
                const result = await response.json().catch(() => ({}));
                if (!response.ok) {
                    throw window.dtfResponseError(result.error || `Could not prepare the upload (${response.status}).`, response);
                }
                return result;
            });
        }

        function putVideoFile(url, file, onProgress) {
            return new Promise((resolve, reject) => {
                const request = new XMLHttpRequest();
                request.open("PUT", url);
                request.setRequestHeader("Content-Type", file.type);
                request.upload.addEventListener("progress", event => {
                    if (event.lengthComputable) onProgress(event.loaded, event.total);
                });
                request.addEventListener("load", () => {
                    if (request.status >= 200 && request.status < 300) resolve();
                    else reject(new Error(`B2 upload failed (${request.status}). Check the bucket CORS rule and try again.`));
                });
                request.addEventListener("error", () => reject(new Error("Video upload failed. Check your connection and the B2 bucket CORS settings.")));
                request.addEventListener("abort", () => reject(new Error("Video upload was cancelled.")));
                request.send(file);
            });
        }

        async function createVideoFingerprint(file, onProgress) {
            const chunkSize = 16 * 1024 * 1024;
            const chunkCount = Math.ceil(file.size / chunkSize);
            const chunkDigests = [];

            for (let offset = 0; offset < file.size; offset += chunkSize) {
                const chunk = await file.slice(offset, Math.min(offset + chunkSize, file.size)).arrayBuffer();
                chunkDigests.push(new Uint8Array(await crypto.subtle.digest("SHA-256", chunk)));
                onProgress(chunkDigests.length, chunkCount);
            }

            const prefix = new TextEncoder().encode(`DTM_VIDEO_FINGERPRINT_V1:${file.size}:`);
            const fingerprintBytes = new Uint8Array(prefix.length + chunkDigests.length * 32);
            fingerprintBytes.set(prefix);
            chunkDigests.forEach((digest, index) => fingerprintBytes.set(digest, prefix.length + index * 32));

            const fingerprint = await crypto.subtle.digest("SHA-256", fingerprintBytes);
            return Array.from(new Uint8Array(fingerprint))
                .map(byte => byte.toString(16).padStart(2, "0"))
                .join("");
        }

        async function findExistingVideoByHash(fileHash) {
            const { data, error } = await supabaseClient
                .from("videos")
                .select("id, title")
                .eq("file_hash", fileHash)
                .maybeSingle();

            if (error) throw new Error(`Video duplicate check failed: ${error.message}`);
            return data;
        }

        async function uploadVideo(file, title, groupTitle, index, total) {
            if (!file.type.startsWith("video/")) {
                throw new Error(`${file.name} is not a recognized video file.`);
            }
            if (file.size > MAX_VIDEO_FILE_SIZE) {
                throw new Error(`${file.name} is larger than 5 GB.`);
            }

            videoProgress.value = 0;
            videoUploadStatus.hidden = false;
            videoProgressText.textContent = `Checking for duplicate ${index}/${total}: ${file.name}`;

            const fileHash = await createVideoFingerprint(file, (completed, chunks) => {
                videoProgress.value = Math.round((completed / chunks) * 100);
                videoProgressText.textContent = `Checking ${index}/${total}: ${file.name} (${videoProgress.value}%)`;
            });
            if (await findExistingVideoByHash(fileHash)) {
                return { duplicate: true };
            }

            videoProgress.value = 0;
            videoProgressText.textContent = `Creating preview ${index}/${total}: ${file.name}`;
            let thumbnailPath = null;
            try {
                const thumbnail = await createVideoThumbnail(file);
                const candidatePath = `video-thumbnails/${crypto.randomUUID()}.webp`;
                const { error: thumbnailError } = await supabaseClient.storage
                    .from(BUCKET_NAME)
                    .upload(candidatePath, thumbnail, {
                        cacheControl: "31536000",
                        contentType: "image/webp",
                        upsert: false
                    });
                if (thumbnailError) throw thumbnailError;
                thumbnailPath = candidatePath;
            } catch (error) {
                console.warn(`Could not save a preview for ${file.name}:`, error);
            }

            try {
                const upload = await requestVideoUploadUrl(file, title, groupTitle);
                await putVideoFile(upload.uploadUrl, file, (loaded, size) => {
                    videoProgress.value = Math.round((loaded / size) * 100);
                    videoProgressText.textContent = `Uploading ${index}/${total}: ${file.name} (${videoProgress.value}%)`;
                });

                const { error } = await supabaseClient.from("videos").insert({
                    title: upload.title,
                    group_title: groupTitle,
                    file_key: upload.fileKey,
                    file_hash: fileHash,
                    thumbnail_path: thumbnailPath,
                    uploader_device_id: window.dtfDeviceId || localStorage.getItem("dtf_device_id") || null,
                    uploader_display_name: localStorage.getItem("name") || sessionStorage.getItem("dtm_name") || "Gallery uploader"
                });
                if (error) throw new Error(`Video uploaded, but could not save its gallery record: ${error.message}`);
            } catch (error) {
                if (thumbnailPath) {
                    await supabaseClient.storage.from(BUCKET_NAME).remove([thumbnailPath]).catch(() => {});
                }
                throw error;
            }

            return { duplicate: false, hasPreview: Boolean(thumbnailPath) };
        }

        function applyView(viewType) {
            container.classList.remove("large-view", "title-view");
            if (viewType === "large") container.classList.add("large-view");
            if (viewType === "title") container.classList.add("title-view");
        }

        viewSelect.addEventListener("change", event => applyView(event.target.value));
        sortSelect.addEventListener("change", event => sortGallery(event.target.value));

        function openPhotoQueueDb() {
            if (!window.indexedDB) return Promise.reject(new Error("This browser does not support resumable photo uploads."));
            if (!photoQueueDbPromise) {
                photoQueueDbPromise = new Promise((resolve, reject) => {
                    const request = indexedDB.open(PHOTO_QUEUE_DB, 1);
                    request.onupgradeneeded = () => {
                        if (!request.result.objectStoreNames.contains(PHOTO_QUEUE_STORE)) {
                            request.result.createObjectStore(PHOTO_QUEUE_STORE, { keyPath: "id" });
                        }
                    };
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => reject(request.error || new Error("Could not open the photo upload queue."));
                });
            }
            return photoQueueDbPromise;
        }

        async function photoQueueTransaction(mode, operation) {
            const db = await openPhotoQueueDb();
            return new Promise((resolve, reject) => {
                const transaction = db.transaction(PHOTO_QUEUE_STORE, mode);
                let result;
                transaction.oncomplete = () => resolve(result);
                transaction.onerror = () => reject(transaction.error || new Error("The photo upload queue could not be updated."));
                transaction.onabort = () => reject(transaction.error || new Error("The photo upload queue update was cancelled."));
                try {
                    result = operation(transaction.objectStore(PHOTO_QUEUE_STORE));
                } catch (error) {
                    transaction.abort();
                    reject(error);
                }
            });
        }

        function schedulePhotoProgressHide(delay = 2500) {
            window.setTimeout(() => {
                if (!photoBatchBusy && !photoUploadActive && !photoQueueRunning && failedPhotoQueueCount === 0) videoUploadStatus.hidden = true;
            }, delay);
        }

        async function getPhotoQueueCount() {
            let count = 0;
            await photoQueueTransaction("readonly", store => {
                const request = store.openCursor();
                request.onsuccess = () => {
                    const cursor = request.result;
                    if (!cursor) return;
                    if (cursor.value.status !== "failed" && cursor.value.status !== "runner-lock" && cursor.value.id !== "__dtm_photo_upload_runner_lock__") count++;
                    cursor.continue();
                };
            });
            return count;
        }

        async function getFailedPhotoQueueIds(limit = 50) {
            const ids = [];
            await photoQueueTransaction("readonly", store => {
                const request = store.openCursor();
                request.onsuccess = () => {
                    const cursor = request.result;
                    if (!cursor || ids.length >= limit) return;
                    if (cursor.value.status === "failed") ids.push(cursor.value.id);
                    if (ids.length < limit) cursor.continue();
                };
            });
            return ids;
        }

        async function getFailedPhotoQueueCount() {
            let count = 0;
            await photoQueueTransaction("readonly", store => {
                const request = store.openCursor();
                request.onsuccess = () => {
                    const cursor = request.result;
                    if (!cursor) return;
                    if (cursor.value.status === "failed") count++;
                    cursor.continue();
                };
            });
            return count;
        }

        async function updatePhotoQueueActions() {
            if (!photoQueueActions) return 0;
            const failedCount = await getFailedPhotoQueueCount();
            failedPhotoQueueCount = failedCount;
            photoQueueActions.hidden = failedCount === 0;
            if (photoQueueFailureSummary) photoQueueFailureSummary.textContent = "";
            if (failedCount) {
                videoUploadStatus.hidden = false;
                if (photoQueueFailureSummary) {
                    photoQueueFailureSummary.textContent = `${failedCount} photo${failedCount === 1 ? "" : "s"} failed permanently. Retry after fixing the policy or validation issue, or clear them.`;
                }
            }
            return failedCount;
        }

        if (retryFailedPhotosButton) {
            retryFailedPhotosButton.addEventListener("click", async () => {
                retryFailedPhotosButton.disabled = true;
                clearFailedPhotosButton.disabled = true;
                try {
                    const retried = await retryFailedPhotoQueueItems();
                    await updatePhotoQueueActions();
                    if (retried) {
                        videoProgress.value = 0;
                        videoProgressText.textContent = `Retrying ${retried} failed photo${retried === 1 ? "" : "s"}…`;
                        await processPhotoQueue(true);
                    }
                } catch (error) {
                    console.error("Could not retry failed photo uploads:", error);
                    showMessage(`Could not retry failed photo uploads: ${error.message}`, "error");
                } finally {
                    retryFailedPhotosButton.disabled = false;
                    clearFailedPhotosButton.disabled = false;
                    const failedCount = await updatePhotoQueueActions().catch(error => {
                        console.error("Could not refresh failed photo actions:", error);
                        return failedPhotoQueueCount;
                    });
                    if (!failedCount) schedulePhotoProgressHide();
                }
            });
        }

        if (clearFailedPhotosButton) {
            clearFailedPhotosButton.addEventListener("click", async () => {
                retryFailedPhotosButton.disabled = true;
                clearFailedPhotosButton.disabled = true;
                let cleared = 0;
                try {
                    while (true) {
                        const ids = await getFailedPhotoQueueIds(50);
                        if (!ids.length) break;
                        await deletePhotoQueueItems(ids);
                        cleared += ids.length;
                        await new Promise(resolve => window.setTimeout(resolve, 0));
                    }
                    const failedCount = await updatePhotoQueueActions();
                    if (!failedCount) {
                        videoProgressText.textContent = `${cleared} failed photo upload${cleared === 1 ? "" : "s"} cleared.`;
                        schedulePhotoProgressHide();
                    }
                } catch (error) {
                    console.error("Could not clear failed photo uploads:", error);
                    showMessage(`Could not clear failed photo uploads: ${error.message}`, "error");
                } finally {
                    retryFailedPhotosButton.disabled = false;
                    clearFailedPhotosButton.disabled = false;
                }
            });
        }

        async function findQueuedPhotoGroupTitle(title) {
            let match = "";
            const target = normalizeGroupTitle(title);
            await photoQueueTransaction("readonly", store => {
                const request = store.openCursor();
                request.onsuccess = () => {
                    const cursor = request.result;
                    if (!cursor) return;
                    if (cursor.value.status !== "failed" && cursor.value.status !== "runner-lock" && normalizeGroupTitle(cursor.value.groupTitle) === target) {
                        match = cursor.value.groupTitle || "";
                        return;
                    }
                    cursor.continue();
                };
            });
            return match;
        }

        function registerPhotoUploadSync() {
            if (!("serviceWorker" in navigator)) return;
            void navigator.serviceWorker.ready.then(registration => {
                if (registration.sync?.register) return registration.sync.register("dtm-photo-upload");
            }).catch(error => console.warn("Could not register background photo upload sync:", error));
        }

        async function savePhotoQueueItem(item) {
            await photoQueueTransaction("readwrite", store => store.put(item));
            registerPhotoUploadSync();
        }

        async function preparePhotoQueueItem(file, displayTitle, groupTitle) {
            const optimizedFile = await optimizePhoto(file);
            if (optimizedFile.size > MAX_FILE_SIZE) {
                throw new Error(`${optimizedFile.name} is larger than ${formatFileSize(MAX_FILE_SIZE)}.`);
            }

            const fileHash = await sha256File(optimizedFile);
            const thumbnail = await createThumbnail(optimizedFile);
            const storagePath = createStoragePath(optimizedFile);
            const item = {
                id: crypto.randomUUID(),
                file: optimizedFile,
                thumbnail,
                fileName: optimizedFile.name,
                displayTitle,
                groupTitle,
                fileHash,
                fileSize: optimizedFile.size,
                fileType: optimizedFile.type,
                storagePath,
                thumbnailPath: getThumbnailPath(storagePath),
                createdAt: Date.now(),
                leaseUntil: 0,
                supabaseUrl: SUPABASE_URL,
                publishableKey: SUPABASE_PUBLISHABLE_KEY,
                uploaderDeviceId: window.dtfDeviceId || localStorage.getItem("dtf_device_id") || null,
                uploaderDisplayName: localStorage.getItem("name") || sessionStorage.getItem("dtm_name") || "Gallery uploader"
            };

            await savePhotoQueueItem(item);
            return item;
        }

        async function deletePhotoQueueItems(ids) {
            await photoQueueTransaction("readwrite", store => ids.forEach(id => store.delete(id)));
        }

        async function retryFailedPhotoQueueItems() {
            let retried = 0;
            while (true) {
                const ids = await getFailedPhotoQueueIds(50);
                if (!ids.length) break;
                await photoQueueTransaction("readwrite", store => {
                    ids.forEach(id => {
                        const request = store.get(id);
                        request.onsuccess = () => {
                            const item = request.result;
                            if (!item || item.status !== "failed") return;
                            delete item.status;
                            delete item.failedAt;
                            delete item.failureReason;
                            delete item.failureStatus;
                            item.leaseUntil = 0;
                            delete item.leaseToken;
                            store.put(item);
                            retried++;
                        };
                    });
                });
                if (ids.length < 50) break;
            }
            return retried;
        }

        async function processPhotoQueue(announce = false) {
            if (!navigator.onLine) {
                const queuedCount = await getPhotoQueueCount();
                if (announce && queuedCount) showMessage(queuedCount + " photo" + (queuedCount === 1 ? "" : "s") + " queued until you reconnect.", "error");
                return { uploaded: 0, duplicates: 0, failures: [] };
            }
            const runner = window.DtmUploadRunner;
            if (!runner || typeof runner.start !== "function") throw new Error("The shared photo upload runner is unavailable. Reload this page and try again.");
            const result = await runner.start();
            if (result.phase === "error") throw new Error(result.message || "The shared photo upload runner failed.");
            const failures = Array.isArray(result.failures) ? result.failures : [];
            const failedCount = await updatePhotoQueueActions().catch(error => {
                console.error("Could not refresh failed photo actions:", error);
                return failedPhotoQueueCount;
            });
            if (announce && (result.uploaded || result.duplicates || failures.length || result.phase === "stopped")) {
                const summary = [];
                if (result.uploaded) summary.push(result.uploaded + " photo" + (result.uploaded === 1 ? "" : "s") + " uploaded");
                if (result.duplicates) summary.push(result.duplicates + " duplicate" + (result.duplicates === 1 ? "" : "s") + " skipped");
                if (failedCount) summary.push(failedCount + " permanently failed; use Retry failed or Clear failed");
                if (result.phase === "stopped") summary.push("upload stopped; pending photos cleared");
                if (failures.length) summary.push(...failures);
                showMessage(summary.join("; ") || "Photo uploads finished.", failures.length || failedCount ? "error" : "success");
            }
            return {
                uploaded: Number(result.uploaded) || 0,
                duplicates: Number(result.duplicates) || 0,
                failures,
                stopped: result.phase === "stopped"
            };
        }

        function getUploadKind(file) {
            if (file.type.startsWith("image/")) return "image";
            if (file.type.startsWith("video/")) return "video";

            const extension = file.name.split(".").pop().toLowerCase();
            if (["jpg", "jpeg", "png", "gif", "webp", "avif", "bmp", "heic", "heif"].includes(extension)) return "image";
            if (["mp4", "m4v", "mov", "webm", "ogv", "ogg", "avi", "mkv", "3gp", "mpeg", "mpg"].includes(extension)) return "video";
            return "";
        }

        function normalizeUploadFile(file, kind) {
            if (file.type.startsWith(`${kind}/`)) return file;

            const extension = file.name.split(".").pop().toLowerCase();
            const knownTypes = {
                jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
                webp: "image/webp", avif: "image/avif", bmp: "image/bmp", heic: "image/heic", heif: "image/heif",
                mp4: "video/mp4", m4v: "video/x-m4v", mov: "video/quicktime", webm: "video/webm",
                ogv: "video/ogg", ogg: "video/ogg", avi: "video/x-msvideo", mkv: "video/x-matroska",
                "3gp": "video/3gpp", mpeg: "video/mpeg", mpg: "video/mpeg"
            };
            const type = knownTypes[extension];
            return type ? new File([file], file.name, { type }) : file;
        }

        input.addEventListener("change", async event => {
            const selectedFiles = Array.from(event.target.files || []);
            if (!selectedFiles.length) return;
            if (photoBatchBusy || photoQueueRunning) {
                input.value = "";
                pendingPhotoGroupTitle = "";
                showMessage("Wait for the current photo upload batch to finish before adding more files.", "error");
                return;
            }

            const addToGroupTitle = pendingPhotoGroupTitle;
            pendingPhotoGroupTitle = "";
            const requestedTitle = addToGroupTitle || requireUploadTitle();
            if (!requestedTitle) {
                input.value = "";
                return;
            }
            photoBatchBusy = true;
            let selectedTitle;
            try {
                selectedTitle = await resolveGroupTitle(requestedTitle);
            } catch (error) {
                input.value = "";
                photoBatchBusy = false;
                showMessage(`Could not prepare the photo upload queue: ${error.message}`, "error");
                return;
            }

            const mediaFiles = selectedFiles.map(file => ({ file, kind: getUploadKind(file) }));
            const photoFiles = mediaFiles.filter(item => item.kind === "image");
            const videoCount = mediaFiles.filter(item => item.kind === "video").length;
            let videoIndex = 0;
            let uploadedPhotos = 0;
            let uploadedVideos = 0;
            let duplicates = 0;
            let previewsMissing = 0;
            let photoUploadStopped = false;
            const failed = [];

            document.body.style.cursor = "progress";
            input.disabled = true;
            uploadTitleInput.disabled = true;
            uploadLabel.disabled = true;
            uploadLabel.classList.add("disabled");
            uploadLabel.textContent = "Uploading...";
            uploadLabel.setAttribute("aria-busy", "true");
            uploadLabel.setAttribute("aria-disabled", "true");

            try {
                if (photoFiles.length) {
                    photoUploadActive = true;
                    videoUploadStatus.hidden = false;
                    videoProgress.value = 0;
                    videoProgressText.textContent = `Preparing photos: 0 / ${photoFiles.length}`;
                }
                for (const [index, { file }] of photoFiles.entries()) {
                    try {
                        videoProgressText.textContent = `Preparing photos: ${index + 1} / ${photoFiles.length} (${file.name})`;
                        const displayTitle = !addToGroupTitle && selectedFiles.length === 1 ? selectedTitle : "";
                        await preparePhotoQueueItem(normalizeUploadFile(file, "image"), displayTitle, selectedTitle);
                    } catch (error) {
                        console.error(`Could not prepare photo ${file.name}:`, error);
                        failed.push(`${file.name}: ${error.message}`);
                    }
                }

                if (photoFiles.length) {
                    const photoResult = await processPhotoQueue();
                    uploadedPhotos += photoResult.uploaded;
                    duplicates += photoResult.duplicates;
                    failed.push(...photoResult.failures);
                    photoUploadStopped = Boolean(photoResult.stopped);
                }

                for (const { file, kind } of mediaFiles) {
                    if (!kind) {
                        failed.push(`${file.name}: unsupported file type`);
                        continue;
                    }
                    if (kind !== "video") continue;

                    videoIndex++;
                    videoUploadStatus.hidden = false;
                    const uploadFileObject = normalizeUploadFile(file, kind);
                    const videoTitle = videoCount === 1 && selectedTitle
                        ? selectedTitle
                        : file.name.replace(/\.[^.]+$/, "");
                    try {
                        const outcome = await uploadVideo(uploadFileObject, videoTitle, selectedTitle, videoIndex, videoCount);
                        if (outcome.duplicate) {
                            duplicates++;
                            continue;
                        }
                        uploadedVideos++;
                        if (!outcome.hasPreview) previewsMissing++;
                    } catch (error) {
                        console.error(error);
                        failed.push(`${file.name}: ${error.message}`);
                    }
                }

                if (videoCount) await loadVideos();
            } catch (error) {
                console.error("Could not process the upload batch:", error);
                failed.push(`Upload batch: ${error.message}`);
            } finally {
                document.body.style.cursor = "";
                input.disabled = false;
                uploadTitleInput.disabled = false;
                uploadLabel.disabled = false;
                uploadLabel.classList.remove("disabled");
                uploadLabel.removeAttribute("aria-disabled");
                uploadLabel.removeAttribute("aria-busy");
                uploadLabel.textContent = "Upload";
                input.accept = "image/*,video/*";
                input.value = "";
                uploadTitleInput.value = "";
                uploadTitleInput.setCustomValidity("");
                uploadTitleInput.classList.remove("invalid");
                photoBatchBusy = false;
                photoUploadActive = false;
                flushPendingPhotoGalleryRefresh();
            }

            const summary = [];
            if (uploadedPhotos) summary.push(`${uploadedPhotos} photo${uploadedPhotos === 1 ? "" : "s"} uploaded`);
            if (uploadedVideos) summary.push(`${uploadedVideos} video${uploadedVideos === 1 ? "" : "s"} uploaded`);
            if (duplicates) summary.push(`${duplicates} duplicate${duplicates === 1 ? "" : "s"} skipped`);
            if (previewsMissing) summary.push(`${previewsMissing} video preview${previewsMissing === 1 ? "" : "s"} unavailable`);
            if (photoUploadStopped) summary.push("Photo upload stopped; pending photos were cleared");
            if (photoFiles.length && failed.some(message => !message.startsWith("Upload batch:"))) {
                const pendingCount = await getPhotoQueueCount().catch(error => {
                    console.error("Could not read the pending photo upload queue:", error);
                    return 0;
                });
                if (pendingCount) summary.push(`${pendingCount} photo${pendingCount === 1 ? "" : "s"} remain queued for retry`);
            }

            if (failed.length) {
                showMessage(`${summary.join("; ") || "No files uploaded"}; ${failed.length} failed. ${failed.join(" | ")}`, "error");
            } else {
                showMessage(summary.length ? `${summary.join("; ")}.` : "Nothing uploaded.", "success");
            }
            schedulePhotoProgressHide();
        });

        function getViewerItems() {
            return viewerMediaType === "videos" ? videoItems : displayedGalleryItems;
        }

        async function startViewerVideo(loadToken) {
            if (loadToken !== viewerLoadToken || zoomedVideo.hidden) return;
            zoomedVideo.autoplay = true;
            zoomedVideo.playsInline = true;
            zoomedVideo.muted = false;
            videoUnmuteButton.hidden = true;
            try {
                await zoomedVideo.play();
            } catch {
                if (loadToken !== viewerLoadToken) return;
                zoomedVideo.muted = true;
                videoUnmuteButton.textContent = "🔊 Tap to unmute";
                videoUnmuteButton.hidden = false;
                try {
                    await zoomedVideo.play();
                } catch {
                    if (loadToken === viewerLoadToken) videoUnmuteButton.textContent = "▶ Tap to play";
                }
            }
            if (loadToken !== viewerLoadToken) {
                zoomedVideo.pause();
                return;
            }
            if (zoomedVideo.muted) {
                videoUnmuteButton.textContent = "🔊 Tap to unmute";
                videoUnmuteButton.hidden = false;
            } else {
                videoUnmuteButton.hidden = true;
            }
        }

        function showCurrentMedia() {
            const items = getViewerItems();
            if (!items.length) {
                closeImage();
                return;
            }

            viewerMediaIndex = (viewerMediaIndex + items.length) % items.length;
            const item = items[viewerMediaIndex];
            const isVideo = viewerMediaType === "videos";
            const loadToken = ++viewerLoadToken;
            currentViewerItem = item;
            currentGroupTitle = String(item.group_title || "Untitled uploads").trim() || "Untitled uploads";
            const currentCommentKey = groupLikeKey(currentGroupTitle);
            if (displayedCommentsKey && displayedCommentsKey !== currentCommentKey) {
                cancelGalleryCommentReply();
                editingCommentId = null;
                editingCommentDraft = "";
            }
            paintGroupLikeButton(modalGroupLikeButton, currentGroupTitle);
            paintGroupCommentButton(currentGroupTitle);
            galleryCommentGroupTitle.textContent = currentGroupTitle;
            if (!galleryCommentDrawer.hidden) void loadCommentsForCurrentGroup(true);

            zoomedVideo.pause();
            zoomedVideo.removeAttribute("src");
            zoomedVideo.load();
            zoomedVideo.autoplay = isVideo;
            zoomedVideo.playsInline = true;
            videoUnmuteButton.hidden = true;
            zoomedImage.hidden = isVideo;
            zoomedVideo.hidden = !isVideo;
            downloadImageButton.hidden = false;
            previousMediaButton.hidden = items.length < 2;
            nextMediaButton.hidden = items.length < 2;
            mediaCaption.textContent = isVideo
                ? item.title || "Untitled video"
                : getDisplayTitle(item.file_name);

            if (!isVideo) {
                currentStoragePath = item.storage_path;
                currentFileName = item.file_name || "image";
                zoomedImage.alt = mediaCaption.textContent;
                zoomedImage.src = item.url;
                return;
            }

            currentStoragePath = "";
            const videoExtension = /\.[a-z0-9]{1,10}$/i.exec(String(item.file_key || ""))?.[0] || ".mp4";
            const videoName = safeFileName(item.title || "video").replace(/\.[a-z0-9]{1,10}$/i, "") || "video";
            currentFileName = `${videoName}${videoExtension}`;
            getPlayableVideoUrl(item.file_key).then(url => {
                if (loadToken !== viewerLoadToken || imageModal.classList.contains("hidden")) return;
                zoomedVideo.src = url;
                zoomedVideo.title = mediaCaption.textContent;
                zoomedVideo.load();
                void startViewerVideo(loadToken);
            }).catch(error => {
                if (loadToken === viewerLoadToken) {
                    console.error("Could not load video preview:", error);
                    showMessage("Could not load this video. Please try again.", "error");
                }
            });
        }

        function syncModalActionRailOrder(isReelsViewer) {
            const buttons = isReelsViewer
                ? [downloadImageButton, modalGroupLikeButton, modalGroupCommentsButton]
                : [modalGroupLikeButton, modalGroupCommentsButton, downloadImageButton];
            buttons.forEach(button => modalActionRail.append(button));
        }

        function openMediaViewer(mediaType, item) {
            viewerMediaType = mediaType;
            if (mediaType === "videos") {
                videoContainer.querySelectorAll("video").forEach(player => player.pause());
            }
            const items = getViewerItems();
            viewerMediaIndex = items.findIndex(candidate => mediaType === "videos"
                ? candidate.id === item.id
                : candidate.storage_path === item.storage_path);
            if (viewerMediaIndex < 0) return;
            const isReelsViewer = window.matchMedia("(max-width: 768px)").matches;
            imageModal.classList.toggle("is-reels-viewer", isReelsViewer);
            syncModalActionRailOrder(isReelsViewer);
            imageModal.classList.remove("hidden");
            document.body.style.overflow = "hidden";
            showCurrentMedia();
        }

        function moveMedia(direction) {
            const items = getViewerItems();
            if (items.length < 2) return;
            viewerMediaIndex = (viewerMediaIndex + direction + items.length) % items.length;
            showCurrentMedia();
        }

        modalGroupLikeButton.addEventListener("click", event => {
            event.preventDefault();
            event.stopPropagation();
            if (currentGroupTitle) void toggleGroupLike(currentGroupTitle);
        });

        modalGroupCommentsButton.addEventListener("click", event => {
            event.preventDefault();
            event.stopPropagation();
            if (galleryCommentDrawer.hidden) openGalleryComments();
            else closeGalleryComments();
        });
        closeGalleryCommentsButton.addEventListener("click", closeGalleryComments);

        videoUnmuteButton.addEventListener("click", async () => {
            if (zoomedVideo.hidden) return;
            videoUnmuteButton.disabled = true;
            try {
                if (zoomedVideo.paused) {
                    zoomedVideo.muted = false;
                    try {
                        await zoomedVideo.play();
                    } catch {
                        zoomedVideo.muted = true;
                        await zoomedVideo.play();
                    }
                } else {
                    zoomedVideo.muted = false;
                }
                videoUnmuteButton.hidden = zoomedVideo.muted;
            } catch {
                videoUnmuteButton.textContent = "▶ Tap to play";
                videoUnmuteButton.hidden = false;
            } finally {
                videoUnmuteButton.disabled = false;
            }
        });

        downloadImageButton.addEventListener("click", async () => {
            if (!currentViewerItem) return;
            const item = currentViewerItem;
            const mediaType = viewerMediaType;
            const storagePath = currentStoragePath;
            const fileName = currentFileName;

            downloadImageButton.disabled = true;
            downloadImageButton.setAttribute("aria-busy", "true");

            try {
                let downloadUrl;
                let revokeUrl = false;
                if (mediaType === "videos") {
                    downloadUrl = await getVideoDownloadUrl(item.file_key, fileName);
                } else {
                    const { data, error } = await supabaseClient.storage.from(BUCKET_NAME).download(storagePath);
                    if (error) throw error;
                    downloadUrl = URL.createObjectURL(data);
                    revokeUrl = true;
                }
                const link = document.createElement("a");
                link.href = downloadUrl;
                link.download = fileName;
                document.body.appendChild(link);
                link.click();
                link.remove();
                if (revokeUrl) setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
            } catch (error) {
                console.error("Could not download media:", error);
                showMessage("Could not download this media. Please try again.", "error");
            } finally {
                downloadImageButton.disabled = false;
                downloadImageButton.removeAttribute("aria-busy");
            }
        });

        zoomedImage.addEventListener("error", () => {
            showMessage("Could not load the original image.", "error");
        });

        function closeImage() {
            viewerLoadToken++;
            zoomedVideo.pause();
            zoomedVideo.autoplay = false;
            zoomedVideo.removeAttribute("src");
            zoomedVideo.load();
            videoUnmuteButton.hidden = true;
            closeGalleryComments();
            imageModal.classList.add("hidden");
            imageModal.classList.remove("is-reels-viewer");
            zoomedImage.removeAttribute("src");
            currentViewerItem = null;
            currentGroupTitle = "";
            document.body.style.overflow = "";
        }

        closeButton.addEventListener("click", closeImage);
        previousMediaButton.addEventListener("click", () => moveMedia(-1));
        nextMediaButton.addEventListener("click", () => moveMedia(1));

        modalViewer.addEventListener("pointerdown", event => {
            if (event.pointerType === "touch" && imageModal.classList.contains("is-reels-viewer") && !event.target.closest(".modal-action-rail, .video-unmute-button")) {
                swipeStart = { x: event.clientX, y: event.clientY };
            }
        });

        modalViewer.addEventListener("pointerup", event => {
            if (!swipeStart) return;
            const distanceX = event.clientX - swipeStart.x;
            const distanceY = event.clientY - swipeStart.y;
            swipeStart = null;
            if (Math.max(Math.abs(distanceX), Math.abs(distanceY)) < 48) return;
            const distance = Math.abs(distanceX) > Math.abs(distanceY) ? distanceX : distanceY;
            moveMedia(distance < 0 ? 1 : -1);
        });

        modalViewer.addEventListener("pointercancel", () => {
            swipeStart = null;
        });

        imageModal.addEventListener("click", event => {
            if (event.target === imageModal) closeImage();
        });

        document.addEventListener("keydown", event => {
            if (imageModal.classList.contains("hidden")) return;
            if (event.key === "Escape") {
                if (!galleryCommentDrawer.hidden) closeGalleryComments();
                else closeImage();
            } else if (event.key === "ArrowLeft") {
                event.preventDefault();
                moveMedia(-1);
            } else if (event.key === "ArrowRight") {
                event.preventDefault();
                moveMedia(1);
            }
        });

        window.addEventListener("online", () => {
            if (photoBatchBusy) return;
            void processPhotoQueue(true).catch(error => {
                console.error("Could not resume pending photo uploads:", error);
                showMessage(`Could not resume pending photo uploads: ${error.message}`, "error");
            });
        });
        document.addEventListener("visibilitychange", () => {
            if (document.hidden) {
                return;
            }
            void loadGroupLikes();
            void loadGroupCommentCounts();
            if (photoBatchBusy) return;
            void processPhotoQueue(true).catch(error => {
                console.error("Could not resume pending photo uploads:", error);
                showMessage(`Could not resume pending photo uploads: ${error.message}`, "error");
            });
        });
        if ("serviceWorker" in navigator) {
            navigator.serviceWorker.addEventListener("message", event => {
                if (event.data?.type === "dtm-photo-upload-complete") requestPhotoGalleryRefresh();
                if (["dtm-photo-upload-complete", "dtm-photo-upload-queue-updated"].includes(event.data?.type)) {
                    void updatePhotoQueueActions().catch(error => console.warn("Could not refresh the photo queue status:", error));
                }
            });
        }

        window.addEventListener("dtm-photo-upload-state", event => {
            const uploadState = event.detail || {};
            photoQueueRunning = Boolean(uploadState.active);
            if (uploadState.phase === "uploading" || uploadState.phase === "waiting" || uploadState.phase === "stopping") {
                photoUploadActive = true;
                videoUploadStatus.hidden = false;
            } else if (!photoBatchBusy) {
                photoUploadActive = false;
            }
            if (uploadState.phase === "complete") requestPhotoGalleryRefresh();
            if (["complete", "stopped", "error", "idle"].includes(uploadState.phase)) {
                void updatePhotoQueueActions().catch(error => console.warn("Could not refresh failed photo actions:", error));
                if (!photoBatchBusy && failedPhotoQueueCount === 0) schedulePhotoProgressHide();
            }
        });

        logoutButton.addEventListener("click", () => {
            localStorage.removeItem("active");
            localStorage.removeItem("status");
        });

        loadUserStatus();
        void loadGroupLikes();
        void loadGroupCommentCounts();
        window.setInterval(() => {
            if (!document.hidden && pendingGroupLikes.size === 0) void loadGroupLikes();
            if (!document.hidden) void loadGroupCommentCounts();
        }, 30000);
        void updatePhotoQueueActions().catch(error => console.warn("Could not read failed photo uploads:", error));
        void loadPhotos().then(() => processPhotoQueue(true)).catch(error => {
            console.error("Could not restore pending photo uploads:", error);
            showMessage(`Could not restore pending photo uploads: ${error.message}`, "error");
        });
       
    
        });
