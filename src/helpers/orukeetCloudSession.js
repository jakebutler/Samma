const {
  ORUKEET_MODEL,
  ORUKEET_PCM_PROTOCOL,
  ORUKEET_PIPELINE_PROTOCOL,
  ORUKEET_CLEANUP_MODEL,
  ORUKEET_ASR_BASES,
  ORUKEET_PIPELINE_BASES,
  isOrukeetClientToken,
} = require("./orukeetProtocol");

function validateSession(data, pipeline = false) {
  if (pipeline) {
    if (
      !ORUKEET_PIPELINE_BASES.includes(data?.baseUrl) ||
      data?.websocketUrl !== `${data.baseUrl.replace("https:", "wss:")}/v1/pipeline/stream` ||
      data.protocol !== ORUKEET_PIPELINE_PROTOCOL ||
      data.model !== ORUKEET_MODEL ||
      data.cleanup !== true ||
      data.cleanupModel !== ORUKEET_CLEANUP_MODEL ||
      data.requireAccountLimits !== true ||
      data.singleUse !== true ||
      data.expiresIn !== 60 ||
      !isOrukeetClientToken(data.clientToken, true)
    )
      throw new Error("Invalid Orukeet pipeline session");
    return {
      baseUrl: data.baseUrl,
      clientToken: data.clientToken,
      protocol: data.protocol,
      requireAccountLimits: true,
    };
  }
  if (
    !ORUKEET_ASR_BASES.includes(data?.baseUrl) ||
    data?.websocketUrl !==
      `${data?.baseUrl?.replace("https:", "wss:")}/v1/audio/transcriptions/stream` ||
    data?.protocol !== ORUKEET_PCM_PROTOCOL ||
    data?.model !== ORUKEET_MODEL ||
    data?.singleUse !== true ||
    data?.expiresIn !== 60 ||
    !isOrukeetClientToken(data?.clientToken)
  ) {
    throw new Error("Invalid Orukeet cloud session");
  }
  return { baseUrl: data.baseUrl, clientToken: data.clientToken };
}

module.exports = { validateSession };
