import { LOCAL_HOST } from "../../lib/execution-host.js";

/** Domain routes. Context is read per request so replaced snapshot state stays current. */
export function authRoutes(context) {
  return async (request, response, url) => {
    const {
      accountQuotas,
      appServerActiveAuthFailoverJobs,
      assertProfileNotActivelyWorking,
      assertProfileNotBound,
      auditLifecycle,
      authProfileManager,
      authRestartJobs,
      checkedProfileSlug,
      deleteAuthProfile,
      hostCodexExecutable,
      jsonResponse,
      latestAuthRestartJob,
      listAuthProfiles,
      localProfilesSupported = false,
      normalizeProfileName,
      prepareProfileDeletion,
      publicAuthRestartJob,
      publicProfileFailoverJob,
      readJsonBody,
      readLocalAuthProfiles,
      runProfileWrite,
      saveHostRuntimeConfig,
      snapshot,
      startAuthRestart,
    } = context();
    const assertProfilesSupported = (hostAlias) => {
      if (hostAlias === LOCAL_HOST && !localProfilesSupported) {
        throw new Error("本机当前系统暂不支持多账号 Profile 管理");
      }
    };
    if (url.pathname === "/api/auth/profiles" && request.method === "GET") {
      try {
        const host = snapshot.hosts.find(
          (candidate) => candidate.alias === url.searchParams.get("host"),
        );
        if (!host?.reachable) {
          jsonResponse(response, 404, { error: "所选主机当前不可连接" });
          return true;
        }
        const runningSessions = host.agents.filter(
          (agent) => agent.rollout?.id && !agent.rollout.isSubagent,
        ).length;
        if (host.alias === LOCAL_HOST && !localProfilesSupported) {
          const localProfiles = await readLocalAuthProfiles();
          jsonResponse(response, 200, {
            ...localProfiles,
            host: host.alias,
            local: true,
            supportsProfileManagement: false,
            runningSessions,
          });
          return true;
        }
        const profiles = await listAuthProfiles(host.alias);
        jsonResponse(response, 200, {
          host: host.alias,
          local: host.alias === LOCAL_HOST,
          supportsProfileManagement: true,
          ...profiles,
          runningSessions,
          restartJob: latestAuthRestartJob(host.alias)
            ? publicAuthRestartJob(latestAuthRestartJob(host.alias))
            : null,
          automaticFailover: publicProfileFailoverJob(
            appServerActiveAuthFailoverJobs.get(host.alias),
          ),
        });
      } catch (error) {
        jsonResponse(response, 502, {
          error: `读取账号 Profiles 失败：${error.message}`,
        });
      }
      return true;
    }

    if (url.pathname === "/api/auth/quota" && request.method === "GET") {
      try {
        const host = snapshot.hosts.find(
          (candidate) => candidate.alias === url.searchParams.get("host"),
        );
        if (!host?.reachable) {
          jsonResponse(response, 404, { error: "所选 SSH 主机当前不可连接" });
          return true;
        }
        const force = url.searchParams.get("refresh") === "1";
        if (url.searchParams.get("all") === "1") {
          const quotas = await accountQuotas.readHostQuotas(host.alias, { force });
          jsonResponse(response, 200, quotas);
        } else {
          const connectionKey = url.searchParams.get("connectionKey") || "active";
          const single = await accountQuotas.readSingleQuota(host.alias, {
            connectionKey,
            force,
          });
          jsonResponse(response, 200, single);
        }
      } catch (error) {
        jsonResponse(response, 502, {
          error: `读取账号额度失败：${error.message}`,
        });
      }
      return true;
    }

    if (url.pathname === "/api/auth/providers" && request.method === "GET") {
      try {
        const host = snapshot.hosts.find(
          (candidate) => candidate.alias === url.searchParams.get("host"),
        );
        if (!host?.reachable) {
          jsonResponse(response, 404, { error: "所选 SSH 主机当前不可连接" });
          return true;
        }
        const force = url.searchParams.get("refresh") === "1";
        jsonResponse(
          response,
          200,
          await accountQuotas.readProviderAuthStatuses(host.alias, { force }),
        );
      } catch (error) {
        jsonResponse(response, 502, {
          error: `读取 Agent 登录状态失败：${error.message}`,
        });
      }
      return true;
    }

    if (
      url.pathname === "/api/auth/profiles/save" &&
      request.method === "POST"
    ) {
      try {
        const body = await readJsonBody(request);
        const host = snapshot.hosts.find(
          (candidate) => candidate.alias === body.host,
        );
        if (!host?.reachable) throw new Error("所选主机当前不可连接");
        assertProfilesSupported(host.alias);
        const profile = normalizeProfileName(body.profileName);
        if (typeof assertProfileNotActivelyWorking === "function") {
          assertProfileNotActivelyWorking(host.alias, profile.slug);
        } else {
          assertProfileNotBound?.(host.alias, profile.slug);
        }
        const account =
          (await listAuthProfiles(host.alias)).currentAccount || null;
        await runProfileWrite(host.alias, "save-current", profile, account);
        jsonResponse(response, 201, {
          ok: true,
          host: host.alias,
          profile,
          account,
        });
      } catch (error) {
        jsonResponse(response, 502, {
          error: `保存当前账号失败：${error.message}`,
        });
      }
      return true;
    }

    if (url.pathname === "/api/auth/login/start" && request.method === "POST") {
      try {
        const body = await readJsonBody(request);
        const host = snapshot.hosts.find(
          (candidate) => candidate.alias === body.host,
        );
        if (!host?.reachable) throw new Error("所选主机当前不可连接");
        assertProfilesSupported(host.alias);
        const targetSlug = normalizeProfileName(body.profileName).slug;
        if (typeof assertProfileNotActivelyWorking === "function") {
          assertProfileNotActivelyWorking(host.alias, targetSlug);
        } else {
          assertProfileNotBound?.(host.alias, targetSlug);
        }
        const job = await authProfileManager.start({
          host: host.alias,
          executable: hostCodexExecutable(host),
          profileName: body.profileName,
        });
        jsonResponse(response, 201, job);
      } catch (error) {
        jsonResponse(response, 502, {
          error: `启动 device auth 失败：${error.message}`,
        });
      }
      return true;
    }

    if (url.pathname === "/api/auth/login/status" && request.method === "GET") {
      const job = authProfileManager.get(url.searchParams.get("jobId"));
      jsonResponse(
        response,
        job ? 200 : 404,
        job || { error: "找不到这条登录任务；Bridge 重启后请重新发起登录" },
      );
      return true;
    }

    if (
      url.pathname === "/api/auth/login/cancel" &&
      request.method === "POST"
    ) {
      try {
        const body = await readJsonBody(request);
        jsonResponse(
          response,
          200,
          await authProfileManager.cancel(body.jobId),
        );
      } catch (error) {
        jsonResponse(response, 404, { error: error.message });
      }
      return true;
    }

    if (
      url.pathname === "/api/auth/profiles/activate" &&
      request.method === "POST"
    ) {
      try {
        const body = await readJsonBody(request);
        const host = snapshot.hosts.find(
          (candidate) => candidate.alias === body.host,
        );
        if (!host?.reachable) throw new Error("所选主机当前不可连接");
        assertProfilesSupported(host.alias);
        const rawSlug =
          body.slug === undefined || body.slug === null
            ? ""
            : String(body.slug).trim();
        let activeProfile = null;
        if (!rawSlug) {
          await runProfileWrite(
            host.alias,
            "clear-default",
            { slug: "default", name: "default" },
            null,
          );
          await auditLifecycle("host-default-profile-selected", {
            host: host.alias,
            profile: "default",
            existingSessionsUnchanged: true,
            remoteSessionSignalSent: false,
          });
        } else {
          const slug = checkedProfileSlug(rawSlug);
          const profile = { slug, name: String(body.name || slug).slice(0, 80) };
          // Account metadata already lives beside the remote profile. Never accept
          // credential-shaped data echoed back by the browser.
          await runProfileWrite(host.alias, "select-default", profile, null);
          await auditLifecycle("host-default-profile-selected", {
            host: host.alias,
            profile: slug,
            existingSessionsUnchanged: true,
            remoteSessionSignalSent: false,
          });
          activeProfile = slug;
        }
        const runningSessions = host.agents.filter(
          (agent) => agent.rollout?.id && !agent.rollout.isSubagent,
        ).length;
        jsonResponse(response, 200, {
          ok: true,
          host: host.alias,
          activeProfile,
          runningSessions,
          restartRequired: false,
        });
      } catch (error) {
        jsonResponse(response, 502, {
          error: `切换账号失败：${error.message}`,
        });
      }
      return true;
    }

    if (
      url.pathname === "/api/auth/agy-profiles/activate" &&
      request.method === "POST"
    ) {
      try {
        const body = await readJsonBody(request);
        const host = snapshot.hosts.find(
          (candidate) => candidate.alias === body.host,
        );
        if (!host?.reachable) {
          jsonResponse(response, 404, { error: "所选主机当前不可连接" });
          return true;
        }
        const rawProfile =
          body.profile === undefined || body.profile === null
            ? ""
            : String(body.profile).trim();
        if (
          rawProfile &&
          (rawProfile === "." ||
            rawProfile === ".." ||
            !/^[a-zA-Z0-9._-]{1,64}$/.test(rawProfile))
        ) {
          jsonResponse(response, 400, { error: "Antigravity 账号配置名称无效" });
          return true;
        }
        if (rawProfile) {
          const statuses = await accountQuotas.readProviderAuthStatuses(host.alias);
          const matched = (statuses?.antigravity?.profiles || []).find(
            (item) => item?.profile === rawProfile,
          );
          if (!matched) {
            jsonResponse(response, 404, {
              error: `未在主机上检测到 Antigravity 独立账号配置：${rawProfile}`,
            });
            return true;
          }
        }
        if (typeof saveHostRuntimeConfig !== "function") {
          throw new Error("未配置主机运行时状态保存通道");
        }
        await saveHostRuntimeConfig(host.alias, {
          defaultAgyProfile: rawProfile,
        });
        await auditLifecycle?.("host-default-agy-profile-selected", {
          host: host.alias,
          profile: rawProfile || "default",
          existingSessionsUnchanged: true,
        });
        jsonResponse(response, 200, {
          ok: true,
          host: host.alias,
          activeProfile: rawProfile,
          restartRequired: false,
        });
      } catch (error) {
        jsonResponse(response, 502, {
          error: `切换 Antigravity 账号失败：${error.message}`,
        });
      }
      return true;
    }

    if (
      url.pathname === "/api/auth/profiles/delete" &&
      request.method === "POST"
    ) {
      try {
        const body = await readJsonBody(request);
        const host = snapshot.hosts.find(
          (candidate) => candidate.alias === body.host,
        );
        if (!host?.reachable) throw new Error("所选主机当前不可连接");
        assertProfilesSupported(host.alias);
        const isHostDefault = body.slug === "__host_default__";
        const slug = isHostDefault
          ? "__host_default__"
          : checkedProfileSlug(body.slug);
        if (body.confirmation !== `${host.alias}:${slug}`) {
          jsonResponse(response, 400, {
            error: "删除确认与目标主机/Profile 不匹配",
          });
          return true;
        }
        const profiles = await listAuthProfiles(host.alias);
        if (isHostDefault) {
          if (!profiles?.defaultAuthPresent) {
            jsonResponse(response, 404, {
              error: "该设备当前不存在默认登录 auth.json",
            });
            return true;
          }
        } else {
          const profile = (profiles?.profiles || []).find(
            (candidate) => candidate.slug === slug,
          );
          if (!profile) {
            jsonResponse(response, 404, { error: "Profile 不存在或已经删除" });
            return true;
          }
        }
        const prep =
          typeof prepareProfileDeletion === "function"
            ? await prepareProfileDeletion(host.alias, slug)
            : (assertProfileNotBound?.(host.alias, slug), null);
        const cancelledLoginJobs = isHostDefault
          ? 0
          : await authProfileManager.cancelForProfile(host.alias, slug);
        const deleted = await deleteAuthProfile(host.alias, slug);
        await auditLifecycle?.("auth-profile-deleted", {
          host: host.alias,
          slug,
          removed: Boolean(deleted?.removed ?? true),
          clearedActive: Boolean(deleted?.clearedActive),
          promotedProfile: deleted?.promotedProfile || null,
          unboundSessions: prep?.unboundSessions || 0,
        });
        jsonResponse(response, 200, {
          ok: true,
          host: host.alias,
          slug,
          removed: Boolean(deleted?.removed ?? true),
          clearedActive: Boolean(deleted?.clearedActive),
          promotedProfile: deleted?.promotedProfile || null,
          unboundSessions: prep?.unboundSessions || 0,
          cancelledLoginJobs,
        });
      } catch (error) {
        jsonResponse(response, error.statusCode || 502, {
          error: `删除 Profile 失败：${error.message}`,
        });
      }
      return true;
    }

    if (url.pathname === "/api/auth/restart" && request.method === "POST") {
      try {
        const body = await readJsonBody(request);
        const host = typeof body.host === "string" ? body.host : "";
        if (!host || body.confirmation !== host) {
          jsonResponse(response, 400, {
            error: "必须明确确认目标主机名后才能重启会话",
          });
          return true;
        }
        assertProfilesSupported(host);
        jsonResponse(response, 202, startAuthRestart(host));
      } catch (error) {
        jsonResponse(response, 502, {
          error: `启动批量重启失败：${error.message}`,
        });
      }
      return true;
    }

    if (
      url.pathname === "/api/auth/restart/status" &&
      request.method === "GET"
    ) {
      const job = authRestartJobs.get(url.searchParams.get("jobId"));
      jsonResponse(
        response,
        job ? 200 : 404,
        job ? publicAuthRestartJob(job) : { error: "找不到这条重启任务" },
      );
      return true;
    }
    return false;
  };
}
