// shadcn ChartContainer, with its utility styles
// expressed in the shared stylesheet used by the Bun app.
import { useId } from "react";
import type { ComponentProps } from "react";
import { ResponsiveContainer } from "recharts";

export { Tooltip as ChartTooltip } from "recharts";

export function ChartContainer({
  children,
}: {
  children: ComponentProps<typeof ResponsiveContainer>["children"];
}): React.JSX.Element {
  const id = useId();
  return (
    <div data-slot="chart" data-chart={id} className="ana-climb-chart">
      <ResponsiveContainer initialDimension={{ width: 900, height: 360 }}>{children}</ResponsiveContainer>
    </div>
  );
}
