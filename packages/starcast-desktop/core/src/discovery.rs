//! Finding sellers through a signed directory: what to ask it, and what to believe of its answer.

use url::form_urlencoded;

use crate::error::Result;
use crate::json::{Json, JsonObject, MAX_SAFE_INTEGER, or_null};
use crate::keys::PublicKey;
use crate::manifest::{Endpoint, OfferingSpec, SignedOfferingManifest, VerificationTier};
use crate::text::Text;
use crate::validate::{Word, optional, read_array, read_finite, read_integer, read_record, words};

words!(OfferingSort { Price = "price", Latency = "latency", Quality = "quality" });

#[derive(Clone, Debug, Default, PartialEq)]
pub struct OfferingFilter {
    /// A `service_id` or one of its aliases.
    pub model: Option<String>,
    pub tier: Option<VerificationTier>,
    pub max_output_nusd: Option<u64>,
    /// 0 to 1.
    pub min_quality: Option<f64>,
    pub sort: Option<OfferingSort>,
    pub limit: Option<u32>,
}

impl OfferingFilter {
    /// The path to `GET` from the directory.
    pub fn path(&self) -> String {
        let number = |value: Option<Json>| value.map(|value| value.to_js_string().to_string());
        let params = [
            ("model", self.model.clone()),
            ("tier", self.tier.map(|tier| tier.as_str().to_owned())),
            ("max_output_nusd", number(self.max_output_nusd.map(Json::from))),
            ("min_quality", number(self.min_quality.map(Json::from))),
            ("sort", self.sort.map(|sort| sort.as_str().to_owned())),
            ("limit", number(self.limit.map(Json::from))),
        ];
        let mut query = form_urlencoded::Serializer::new(String::new());
        for (name, value) in params {
            if let Some(value) = value {
                query.append_pair(name, &value);
            }
        }
        format!("/v1/offerings?{}", query.finish())
    }
}

/// One offering of one seller, with what the directory measured.
#[derive(Clone, Debug, PartialEq)]
pub struct SellerCandidate {
    pub offering: OfferingSpec,
    /// Mean score of recent probes, 0 to 1. `None` if the directory does not probe.
    pub quality_score: Option<f64>,
    pub ttft_ms: Option<f64>,
    pub tokens_per_sec: Option<f64>,
    pub last_probe_at_unix: Option<u64>,
    /// As the seller signed it, so a buyer can check prices without trusting the directory.
    pub manifest: SignedOfferingManifest,
}

impl SellerCandidate {
    /// Names the seller in `/v1/route/:seller_id/...`.
    pub fn seller_id(&self) -> PublicKey {
        self.manifest.manifest().seller
    }

    /// `infer`, `voucher` and `close` are below this URL.
    pub fn base_url(&self, directory_url: &str) -> String {
        match &self.manifest.manifest().endpoint {
            Endpoint::Direct(url) => format!("{url}/v1"),
            Endpoint::Tunnel => {
                format!("{}/v1/route/{}", directory_url.trim_end_matches('/'), self.seller_id())
            }
        }
    }

    pub fn to_json(&self) -> JsonObject {
        JsonObject::new()
            .with("seller_id", self.seller_id())
            .with("offering", self.offering.to_json())
            .with("quality_score", or_null(self.quality_score))
            .with("ttft_ms", or_null(self.ttft_ms))
            .with("tokens_per_sec", or_null(self.tokens_per_sec))
            .with("last_probe_at_unix", or_null(self.last_probe_at_unix))
            .with("manifest", self.manifest.to_json())
    }

    /// `None` if the signed manifest does not back up what the directory says.
    pub fn check(value: &Json, now_unix: u64, allow_local_endpoints: bool) -> Option<Self> {
        let raw = value.as_object()?;
        let manifest = SignedOfferingManifest::verify(raw.get("manifest")?, now_unix, allow_local_endpoints).ok()?;
        let claimed = raw.get("offering")?.as_object()?.get("service_id")?;
        let offerings = &manifest.manifest().offerings;
        let offering = offerings.iter().find(|offering| *claimed == Json::from(offering.service_id.as_str()))?;
        if raw.get("seller_id") != Some(&Json::from(manifest.manifest().seller)) {
            return None;
        }
        let measure = |name: &str, max| optional(raw.get(name), |value| read_finite(value, &name, max)).ok();
        Some(Self {
            offering: offering.clone(),
            quality_score: measure("quality_score", 1)?,
            ttft_ms: measure("ttft_ms", MAX_SAFE_INTEGER)?,
            tokens_per_sec: measure("tokens_per_sec", MAX_SAFE_INTEGER)?,
            last_probe_at_unix: optional(raw.get("last_probe_at_unix"), |value| {
                read_integer(value, &"last_probe_at_unix", 0, MAX_SAFE_INTEGER)
            })
            .ok()?,
            manifest,
        })
    }
}

/// Reads the answer to `OfferingFilter::path` and leaves out every candidate that does not check out.
pub fn read_offerings(reply: &Json, now_unix: u64, allow_local_endpoints: bool) -> Result<Vec<SellerCandidate>> {
    let reply = read_record(Some(reply), &"offerings reply")?;
    let entries = read_array(reply.get("offerings"), &"offerings", 10_000)?;
    Ok(entries.iter().filter_map(|entry| SellerCandidate::check(entry, now_unix, allow_local_endpoints)).collect())
}

/// Any answer of the directory whose status is not 2xx.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DirectoryRefusal {
    pub status: u16,
    pub code: Text,
    pub message: Text,
}

impl DirectoryRefusal {
    /// `body` is `None` if it was not JSON.
    pub fn read(status: u16, body: Option<&Json>) -> Self {
        let error = body.and_then(Json::as_object).and_then(|body| body.get("error")).and_then(Json::as_object);
        let shown = |name: &str| match error.and_then(|error| error.get(name)) {
            Some(Json::String(text)) => Some(text.clone()),
            _ => None,
        };
        Self {
            status,
            code: shown("code").unwrap_or_else(|| Text::from("unknown")),
            message: shown("message")
                .unwrap_or_else(|| Text::from(format!("The directory answered with HTTP {status}"))),
        }
    }
}
