// Multi-model discussion API.
//
// A stateless completion endpoint for the "same-topic discussion / debate /
// relay" workspace: the renderer owns the shared transcript and asks one
// selected participant model at a time for its next contribution. Server-side
// it is one resolved model, one tool-free Chat request, no Agent session, no
// persistence and no tool execution. The participant's role and the shared
// transcript are supplied by the renderer in the `system` and `body` fields.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;
use axum::routing::post;
use axum::{Json, Router};
use nomifun_api_types::ApiResponse;
use nomifun_common::AppError;
use nomifun_model_invoke::{ModelInvokeService, ModelRef, TextTransformRequest};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Deserialize)]
pub struct DiscussionTurnRequest {
    pub provider_id: String,
    pub model: String,
    pub system: String,
    pub body: String,
    /// Optional output budget; clamped to [64, 4096].
    #[serde(default)]
    pub max_output_tokens: Option<u32>,
    /// Optional whole-request timeout in seconds; clamped to [10, 120].
    #[serde(default)]
    pub timeout_seconds: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiscussionTurnResponse {
    pub text: String,
}

#[derive(Clone)]
pub struct DiscussionRouterState {
    pub model_invoke: Arc<ModelInvokeService>,
}

pub fn discussion_routes(state: DiscussionRouterState) -> Router {
    Router::new()
        .route("/api/discussion/complete", post(complete))
        .with_state(state)
}

async fn complete(
    State(state): State<DiscussionRouterState>,
    Json(request): Json<DiscussionTurnRequest>,
) -> Result<Json<ApiResponse<DiscussionTurnResponse>>, AppError> {
    let provider_id = request.provider_id.trim();
    let model = request.model.trim();
    if provider_id.is_empty() || model.is_empty() {
        return Err(AppError::BadRequest("discussion participant model is required".into()));
    }
    let max_output_tokens = request.max_output_tokens.unwrap_or(1024).clamp(64, 4096);
    let timeout_seconds = request.timeout_seconds.unwrap_or(90).clamp(10, 120);
    let selection = ModelRef {
        provider_id: provider_id.to_owned(),
        model: model.to_owned(),
    };
    let t = TextTransformRequest {
        system: &request.system,
        body: &request.body,
        max_output_tokens,
        max_output_utf8_bytes: 256 * 1024,
        timeout: Duration::from_secs(timeout_seconds),
    };
    let result = state
        .model_invoke
        .transform_text(&selection, t, CancellationToken::new(), |_| {})
        .await
        .map_err(|error| AppError::Internal(format!("discussion model call failed: {error}")))?;
    Ok(Json(ApiResponse::ok(DiscussionTurnResponse { text: result.text })))
}
