// An audit model of the session parse in `src/AgentRoutes.ts` and the route it
// feeds in `AgentApi.serve`.
//
// `sessionOf` decodes the session segment and returns `None` for a malformed
// percent escape. `objectPathOf` does not decode the session; it only checks
// the prefix, so the same request still yields an object-local route.
// `conversationOf` turns the failed parse into `""`, and `agentApiServe` calls
// `conversations.getByName("")` instead of answering 404. A request that names
// no valid session is served by an empty-named conversation.
//
// `REJECTS_INVALID_SESSION` is the audit switch. `true` treats a request whose
// session does not parse as outside the session prefix (404). `false` is the
// current routes: the request reaches the object with the empty session name.
//
// Not covered: percent-decoding of the remainder, path normalization, and the
// names a platform's `getByName` accepts.

module RouteParse {
  const REJECTS_INVALID_SESSION: bool

  type RouteState = {
    // The request's session segment: "valid", "malformed", "missing", "outside".
    request: str,
    // Whether `objectPathOf` returned Some.
    objectPath: bool,
    // "valid" | "none" when the parse failed or there was no segment.
    session: str,
    // "none" | "notFound" | "served"
    outcome: str,
    emptyConversations: int,
    served: int,
  }

  var s: RouteState

  action init: bool = all {
    s' = {
      request: "none",
      objectPath: false,
      session: "none",
      outcome: "none",
      emptyConversations: 0,
      served: 0,
    },
  }

  // A well-formed session under the prefix.
  action validRequestAction: bool = all {
    s.request == "none",
    s' = {
      ...s,
      request: "valid",
      objectPath: true,
      session: "valid",
      outcome: "served",
      served: s.served + 1,
    },
  }

  // A session segment that fails `decodeURIComponent`. `objectPathOf` still
  // finds the remainder; only `sessionOf` knows the session is unreadable.
  action malformedRequestAction: bool = all {
    s.request == "none",
    s' = if (REJECTS_INVALID_SESSION)
      {
        ...s,
        request: "malformed",
        objectPath: true,
        session: "none",
        outcome: "notFound",
      }
    else
      {
        ...s,
        request: "malformed",
        objectPath: true,
        session: "none",
        outcome: "served",
        emptyConversations: s.emptyConversations + 1,
        served: s.served + 1,
      },
  }

  // No session segment at all: the route has no object path either.
  action missingSessionAction: bool = all {
    s.request == "none",
    s' = {
      ...s,
      request: "missing",
      objectPath: false,
      session: "none",
      outcome: "notFound",
    },
  }

  // A path outside the session prefix.
  action outsidePrefixAction: bool = all {
    s.request == "none",
    s' = {
      ...s,
      request: "outside",
      objectPath: false,
      session: "none",
      outcome: "notFound",
    },
  }

  action step: bool = any {
    validRequestAction,
    malformedRequestAction,
    missingSessionAction,
    outsidePrefixAction,
  }

  // Safety: a served request named a session that parsed.
  val servedHasParsedSession: bool = s.outcome != "served" or s.session == "valid"

  // Safety: no request is routed to the empty conversation name.
  val neverServesEmptyConversation: bool = s.emptyConversations == 0

  // Safety: only a request with an object path can be served.
  val servedHasObjectPath: bool = s.outcome != "served" or s.objectPath

  // Audit witnesses.
  val malformedReached: bool = s.request == "malformed"
  val validReached: bool = s.request == "valid"
  val notFoundReached: bool = s.outcome == "notFound"
  val emptyConversationReached: bool = s.emptyConversations > 0
}

// The current routes: an unreadable session becomes the empty conversation.
module routeCurrent {
  import RouteParse(REJECTS_INVALID_SESSION = false).*
}

// The intended routes: an unreadable session is outside the prefix.
module routeIntended {
  import RouteParse(REJECTS_INVALID_SESSION = true).*
}
