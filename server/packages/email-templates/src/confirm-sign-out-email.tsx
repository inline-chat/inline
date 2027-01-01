import * as React from "react"
import { Body, Button, Container, Head, Html, Img, Text } from "@react-email/components"

type Device = { app: string; signedIn: string | undefined }

/** Only what our own lists and clocks say. A thief may be the one asking, and can change names. */
export type ConfirmSignOutEmailProps = {
  asking: Device
  signingOut: Device
  url: string
}

export const describeSignOutDevice = ({ app, signedIn }: Device): string => signedIn ? `${app}, signed in ${signedIn}` : app

const text = { fontSize: "16px", lineHeight: "24px" }
const note = { color: "#73737a", fontSize: "13px", lineHeight: "19px", margin: "0" }

export function ConfirmSignOutEmail({ asking, signingOut, url }: ConfirmSignOutEmailProps) {
  return (
    <Html>
      <Head>
        <meta name="color-scheme" content="light dark" />
        <meta name="supported-color-schemes" content="light dark" />
      </Head>
      <Body style={{ margin: "0", padding: "0" }}>
        <Container
          style={{
            padding: "28px 28px 32px",
            fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif",
          }}
        >
          <Img
            src="https://inline.chat/inline-logo-nav@2x.png"
            alt="Inline"
            width="40"
            height="40"
            style={{ display: "block", margin: "0 0 20px 0" }}
          />
          <Text style={{ ...text, margin: "0 0 16px 0" }}>Hey,</Text>
          <Text style={{ ...text, margin: "0 0 12px 0" }}>A new device asked to sign out another one on your account.</Text>
          <Text style={{ ...text, margin: "0" }}>
            New device: {describeSignOutDevice(asking)}
            <br />
            Other device: {describeSignOutDevice(signingOut)}
          </Text>
          <Button
            href={url}
            style={{
              display: "inline-block",
              margin: "20px 0",
              padding: "12px 20px",
              borderRadius: "12px",
              backgroundColor: "#171717",
              color: "#ffffff",
              fontSize: "15px",
              fontWeight: 600,
              textDecoration: "none",
            }}
          >
            Review
          </Button>
          <Text style={note}>The link works for 1 hour.</Text>
          <Text style={note}>Not you? Open it and sign out the new device.</Text>
          <Text style={{ ...text, margin: "24px 0 0 0" }}>Inline Team</Text>
        </Container>
      </Body>
    </Html>
  )
}
